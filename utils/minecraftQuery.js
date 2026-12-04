/**
 * Motore di interrogazione Server Minecraft Java Edition
 *
 * Utilizza HTTPS REST API (mcstatus.io v2 come sorgente primaria e mcsrvstat.us v3 come fallback)
 * per garantire compatibilità totale su Render (che blocca UDP raw per GS4 Query) e risoluzione DNS SRV.
 * Include protezione anti-SSRF, euristica offline per proxy Aternos, misurazione opzionale latenza TCP e cache RAM.
 */

const net = require('node:net');
const dns = require('node:dns').promises;
const { version: botVersion } = require('../package.json');

const CACHE_TTL_MS = 45 * 1000; // 45s cache locale per evitare spam verso API esterne
const FETCH_TIMEOUT_MS = 5000;
const TCP_PING_TIMEOUT_MS = 2500;

const statusCache = new Map();

/**
 * Verifica se un indirizzo IPv4 appartiene a reti private, loopback o riservate (Anti-SSRF)
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true;                          // 0.0.0.0/8
  if (a === 10) return true;                         // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true;                        // 127.0.0.0/8 Loopback
  if (a === 169 && b === 254) return true;           // 169.254.0.0/16 Link-local / Cloud Metadata
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12
  if (a === 192 && b === 0) return true;             // 192.0.0.0/24 & 192.0.2.0/24
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
  if (a >= 224) return true;                         // Multicast / Reserved
  return false;
}

/**
 * Verifica se un IP (v4 o v6) è privato o riservato
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIP(ip) {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIPv4(ip);
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateIPv4(lower.replace('::ffff:', ''));
    }
    return true; // Per sicurezza su server Minecraft pubblici si bloccano IPv6 letterali non routabili/privati
  }
  return false;
}

/**
 * Sanifica e valida un indirizzo host + porta di un server Minecraft Java
 * @param {string} rawHost
 * @param {number|string|null} [rawPort=null]
 * @returns {{ valid: boolean, host?: string, port?: number|null, address?: string, error?: string }}
 */
function sanitizeAndValidateTarget(rawHost, rawPort = null) {
  if (!rawHost || typeof rawHost !== 'string') {
    return { valid: false, error: 'Indirizzo server mancante.' };
  }

  let cleaned = rawHost.trim().toLowerCase();
  cleaned = cleaned.replace(/^(mc|minecraft|https?):\/\//i, '');
  cleaned = cleaned.replace(/\/+$/, '');

  if (!cleaned || /[\s/?#@\\]/.test(cleaned)) {
    return { valid: false, error: 'Formato indirizzo non valido. Usa un dominio o IP valido (es. play.esempio.it).' };
  }

  let host = cleaned;
  let parsedPort = null;

  if (cleaned.includes(':')) {
    const colonParts = cleaned.split(':');
    if (colonParts.length !== 2) {
      return { valid: false, error: 'Indirizzo o porta non validi.' };
    }
    host = colonParts[0];
    const portCandidate = Number(colonParts[1]);
    if (!Number.isInteger(portCandidate) || portCandidate < 1 || portCandidate > 65535) {
      return { valid: false, error: 'Porta non valida (deve essere compresa tra 1 e 65535).' };
    }
    parsedPort = portCandidate;
  }

  // Se la porta è passata esplicitamente dal form, ha precedenza
  if (rawPort !== null && rawPort !== undefined && String(rawPort).trim() !== '') {
    const explicitPort = Number(rawPort);
    if (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) {
      return { valid: false, error: 'Porta non valida (deve essere compresa tra 1 e 65535).' };
    }
    parsedPort = explicitPort;
  }

  if (host.length > 253 || !/^[a-z0-9.-]+$/.test(host) || host.startsWith('.') || host.endsWith('.') || host.startsWith('-') || host.endsWith('-')) {
    return { valid: false, error: 'Hostname non valido.' };
  }

  // Richiede almeno un punto (blocca "localhost" e nomi interni single-label)
  if (!host.includes('.')) {
    return { valid: false, error: 'Inserisci un dominio pubblico completo o un indirizzo IPv4 valido.' };
  }

  // Blocca suffissi locali o interni
  if (/\.(localhost|local|internal|lan|home|arpa|localdomain)$/i.test(host)) {
    return { valid: false, error: 'Domini locali o privati non consentiti.' };
  }

  // Blocca IPv4 privati/loopback
  if (net.isIP(host) !== 0 && isPrivateOrReservedIP(host)) {
    return { valid: false, error: 'Indirizzi IP privati o locali non consentiti.' };
  }

  // Se la porta è 25565 su un dominio, la lasciamo opzionale se non specificata dall'utente per preservare i record DNS SRV
  const address = parsedPort ? `${host}:${parsedPort}` : host;
  return { valid: true, host, port: parsedPort, address };
}

/**
 * Rileva server Aternos / proxy dormienti che rispondono "online: true" ma sono di fatto spenti
 * @param {boolean} rawOnline
 * @param {number} playersOnline
 * @param {number} playersMax
 * @param {string[]} motdLines
 * @returns {boolean}
 */
function detectOfflineProxy(rawOnline, playersOnline, playersMax, motdLines) {
  if (!rawOnline) return false;
  const motdText = (motdLines || []).join(' ').toLowerCase();

  if (
    motdText.includes('this server is offline') ||
    motdText.includes('server is offline') ||
    motdText.includes('server is currently offline') ||
    motdText.includes('server is hibernating')
  ) {
    return true;
  }

  if (playersMax === 0 && playersOnline === 0) {
    return true;
  }

  return false;
}

/**
 * Misura la latenza TCP reale verso il server Java (con protezione anti-SSRF su DNS lookup e SRV)
 * Restituisce null se il server blocca ping diretti o va in timeout.
 * @param {string} host
 * @param {number|null} port
 * @returns {Promise<number|null>}
 */
async function measureJavaTcpLatency(host, port = null) {
  let targetHost = host;
  let targetPort = port || 25565;

  // Risoluzione DNS SRV se la porta non è esplicita
  if (!port && net.isIP(host) === 0) {
    try {
      const srvRecords = await dns.resolveSrv(`_minecraft._tcp.${host}`);
      if (Array.isArray(srvRecords) && srvRecords.length > 0 && srvRecords[0].name) {
        targetHost = srvRecords[0].name;
        targetPort = srvRecords[0].port || 25565;
      }
    } catch (_) {
      // Nessun record SRV presente: prosegue su host:25565
    }
  }

  let resolvedIp = targetHost;
  if (net.isIP(targetHost) === 0) {
    try {
      const lookupRes = await dns.lookup(targetHost, { family: 4 });
      resolvedIp = lookupRes.address;
    } catch (_) {
      return null;
    }
  }

  // Blocca DNS rebinding verso IP privati/interni
  if (isPrivateOrReservedIP(resolvedIp)) {
    return null;
  }

  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const socket = net.createConnection({ host: resolvedIp, port: targetPort });
    socket.setTimeout(TCP_PING_TIMEOUT_MS);

    socket.on('connect', () => {
      const elapsed = Math.max(1, Date.now() - start);
      socket.destroy();
      finish(elapsed);
    });

    socket.on('timeout', () => {
      socket.destroy();
      finish(null);
    });

    socket.on('error', () => {
      socket.destroy();
      finish(null);
    });
  });
}

/**
 * Interroga mcstatus.io API v2 (sorgente primaria)
 */
async function fetchFromMcStatusIo(address) {
  const url = `https://api.mcstatus.io/v2/status/java/${encodeURIComponent(address)}?query=true`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': `JARVIS-Discord-Bot/${botVersion}`,
      'Accept': 'application/json'
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  if (!res.ok) {
    throw new Error(`mcstatus.io HTTP ${res.status}`);
  }

  const raw = await res.json();
  const rawOnline = Boolean(raw.online);

  const motdLines = raw.motd && raw.motd.clean
    ? String(raw.motd.clean).split('\n').map(l => l.trim()).filter(Boolean)
    : [];

  const playersOnline = Number(raw.players?.online || 0);
  const playersMax = Number(raw.players?.max || 0);

  const playersList = Array.isArray(raw.players?.list)
    ? raw.players.list
      .map(p => (typeof p === 'string' ? p : (p?.name_clean || p?.name_raw || p?.name || '')).trim())
      .filter(Boolean)
    : [];

  let iconBase64 = null;
  if (typeof raw.icon === 'string' && raw.icon.includes('base64,')) {
    iconBase64 = raw.icon.split('base64,')[1] || null;
  }

  const version = raw.version?.name_clean || raw.version?.name_raw || '';
  const software = typeof raw.software === 'string'
    ? raw.software
    : (raw.software?.brand || raw.software?.name || '');

  const plugins = Array.isArray(raw.plugins)
    ? raw.plugins.map(p => (typeof p === 'string' ? p : p?.name)).filter(Boolean)
    : [];

  return {
    rawOnline,
    version: String(version || '').trim(),
    software: String(software || '').trim(),
    motdLines,
    playersOnline,
    playersMax,
    playersList,
    iconBase64,
    iconUrl: iconBase64 ? `https://api.mcstatus.io/v2/icon/${encodeURIComponent(address)}` : null,
    plugins,
    provider: 'mcstatus.io'
  };
}

/**
 * Interroga mcsrvstat.us API v3 (fallback automatico)
 */
async function fetchFromMcSrvStat(address) {
  const url = `https://api.mcsrvstat.us/3/${encodeURIComponent(address)}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': `JARVIS-Discord-Bot/${botVersion}`,
      'Accept': 'application/json'
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  if (!res.ok) {
    throw new Error(`mcsrvstat.us HTTP ${res.status}`);
  }

  const raw = await res.json();
  const rawOnline = Boolean(raw.online);

  const motdLines = Array.isArray(raw.motd?.clean)
    ? raw.motd.clean.map(l => String(l).trim()).filter(Boolean)
    : [];

  const playersOnline = Number(raw.players?.online || 0);
  const playersMax = Number(raw.players?.max || 0);

  const playersList = Array.isArray(raw.players?.list)
    ? raw.players.list
      .map(p => (typeof p === 'string' ? p : (p?.name || '')).trim())
      .filter(Boolean)
    : [];

  let iconBase64 = null;
  if (typeof raw.icon === 'string' && raw.icon.includes('base64,')) {
    iconBase64 = raw.icon.split('base64,')[1] || null;
  }

  const plugins = Array.isArray(raw.plugins?.names) ? raw.plugins.names : [];

  return {
    rawOnline,
    version: String(raw.version || '').trim(),
    software: String(raw.software || '').trim(),
    motdLines,
    playersOnline,
    playersMax,
    playersList,
    iconBase64,
    iconUrl: iconBase64 ? `https://api.mcsrvstat.us/icon/${encodeURIComponent(address)}` : null,
    plugins,
    provider: 'mcsrvstat.us'
  };
}

/**
 * Recupera e normalizza lo stato di un server Minecraft Java
 * @param {Object} params
 * @param {string} params.host
 * @param {number|null} [params.port=null]
 * @param {boolean} [params.detectAternosOffline=true]
 * @param {boolean} [params.includeLatency=true]
 * @param {boolean} [params.bypassCache=false]
 * @returns {Promise<Object>}
 */
async function fetchMinecraftStatus({
  host,
  port = null,
  detectAternosOffline = true,
  includeLatency = true,
  bypassCache = false
}) {
  const validated = sanitizeAndValidateTarget(host, port);
  if (!validated.valid) {
    throw new Error(validated.error);
  }

  const cacheKey = `${validated.address}:${Boolean(detectAternosOffline)}`;
  const now = Date.now();

  if (!bypassCache && statusCache.has(cacheKey)) {
    const cached = statusCache.get(cacheKey);
    if (now < cached.expiresAt) {
      return cached.data;
    }
  }

  let parsed = null;
  let lastError = null;

  try {
    parsed = await fetchFromMcStatusIo(validated.address);
  } catch (err1) {
    lastError = err1;
    try {
      parsed = await fetchFromMcSrvStat(validated.address);
    } catch (err2) {
      throw new Error(`Impossibile interrogare il server Minecraft (${err1.message} / ${err2.message})`);
    }
  }

  const isOfflineProxy = detectAternosOffline
    ? detectOfflineProxy(parsed.rawOnline, parsed.playersOnline, parsed.playersMax, parsed.motdLines)
    : false;

  const online = parsed.rawOnline && !isOfflineProxy;

  // Misura latenza TCP solo se il server risulta davvero online
  let latencyMs = null;
  if (online && includeLatency) {
    latencyMs = await measureJavaTcpLatency(validated.host, validated.port).catch(() => null);
  }

  // Deduplica nomi giocatori
  const uniquePlayers = Array.from(new Set(parsed.playersList));

  const normalized = {
    online,
    rawOnline: parsed.rawOnline,
    isOfflineProxy,
    host: validated.host,
    port: validated.port,
    address: validated.address,
    version: online ? parsed.version : '',
    software: online ? parsed.software : '',
    motdLines: parsed.motdLines,
    playersOnline: online ? parsed.playersOnline : 0,
    playersMax: online ? parsed.playersMax : 0,
    playersList: online ? uniquePlayers : [],
    playersSampleLimited: online && parsed.playersOnline > uniquePlayers.length,
    iconBase64: online ? parsed.iconBase64 : null,
    iconUrl: online ? parsed.iconUrl : null,
    plugins: online ? parsed.plugins : [],
    latencyMs,
    provider: parsed.provider,
    retrievedAt: now,
    fallbackUsed: Boolean(lastError)
  };

  statusCache.set(cacheKey, {
    data: normalized,
    expiresAt: now + CACHE_TTL_MS
  });

  // Pulizia periodica cache
  if (statusCache.size > 200) {
    for (const [k, v] of statusCache.entries()) {
      if (now >= v.expiresAt) statusCache.delete(k);
    }
  }

  return normalized;
}

module.exports = {
  sanitizeAndValidateTarget,
  isPrivateOrReservedIP,
  detectOfflineProxy,
  fetchMinecraftStatus
};
