/**
 * Renderer Grafico PNG "Style Card" per Server Minecraft Java (@napi-rs/canvas)
 *
 * Genera card visive ad alta definizione (1100px) ispirate al pannello Discord di Falix:
 * - Status Card principale (icona server, pillola stato, gauge Slot/Ping, testine giocatori online, footer IP)
 * - Players Grid Card (griglia 3x3 con testine pixelate 2D e nickname dei giocatori online)
 * - Alert Card compatta (avvisi cambio stato Online / Offline con banda laterale colorata)
 *
 * Usa font @fontsource/inter e @fontsource/jetbrains-mono per resa identica su Windows e Render Linux.
 */

const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');

const FONT_UI = 'Inter';
const FONT_MONO = 'JetBrains Mono';

// Registra i font bundled una sola volta
let fontsInitialized = false;
function ensureFontsRegistered() {
  if (fontsInitialized) return;
  fontsInitialized = true;

  const fontFiles = [
    [require.resolve('@fontsource/inter/files/inter-latin-400-normal.woff2'), FONT_UI],
    [require.resolve('@fontsource/inter/files/inter-latin-600-normal.woff2'), FONT_UI],
    [require.resolve('@fontsource/inter/files/inter-latin-700-normal.woff2'), FONT_UI],
    [require.resolve('@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2'), FONT_MONO],
    [require.resolve('@fontsource/jetbrains-mono/files/jetbrains-mono-latin-700-normal.woff2'), FONT_MONO]
  ];

  for (const [fontPath, family] of fontFiles) {
    try {
      GlobalFonts.registerFromPath(fontPath, family);
    } catch (err) {
      console.warn(`⚠️ [CardRenderer] Impossibile registrare font ${family}:`, err.message);
    }
  }
}

// Palette colori dark coordinata con Discord e stile visuale Falix
const COLORS = {
  cardBg: '#141421',
  footerBg: '#0a0a15',
  tileBg: '#191931',
  tileBorder: 'rgba(255, 255, 255, 0.07)',
  hairline: 'rgba(255, 255, 255, 0.08)',
  ink: '#ffffff',
  inkSoft: '#d8e2ef',
  secondary: '#9da9bb',
  muted: '#7a8699',
  online: '#34d399',
  onlineBg: 'rgba(52, 211, 153, 0.14)',
  offline: '#f87171',
  offlineBg: 'rgba(248, 113, 113, 0.14)',
  stopped: '#9da9bb',
  stoppedBg: 'rgba(157, 169, 187, 0.12)',
  warn: '#fbbf24',
  blue: '#3b82f6',
  cyan: '#00b4d8',
  ringTrack: 'rgba(255, 255, 255, 0.09)'
};

// Cache LRU leggera per testine giocatore (evita fetch ripetuti)
const HEAD_CACHE_TTL_MS = 30 * 60 * 1000;
const playerHeadCache = new Map();

/**
 * Disegna un rettangolo con angoli arrotondati
 */
function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Tronca un testo alla larghezza massima in pixel aggiungendo "…"
 */
function fitText(ctx, text, maxWidth) {
  const str = String(text || '');
  if (ctx.measureText(str).width <= maxWidth) return str;
  let trimmed = str;
  while (trimmed.length > 1 && ctx.measureText(trimmed + '…').width > maxWidth) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed + '…';
}

/**
 * Formatta una durata in ms in formato compatto (es. "3h 12m" o "14m")
 */
function formatUptime(ms) {
  if (!ms || ms < 0) return '—';
  const totalMin = Math.floor(ms / 60000);
  if (totalMin < 1) return '< 1m';
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}g ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

/**
 * Disegna l'icona pixel-art 8x8 del blocco d'erba Minecraft come fallback
 */
function drawGrassBlockIcon(ctx, x, y, size, dimmed = false) {
  const grid = [
    ['#5fae3c', '#5fae3c', '#4b8f2c', '#5fae3c', '#5fae3c', '#4b8f2c', '#5fae3c', '#5fae3c'],
    ['#4b8f2c', '#5fae3c', '#5fae3c', '#4b8f2c', '#5fae3c', '#5fae3c', '#4b8f2c', '#5fae3c'],
    ['#5fae3c', '#4b8f2c', '#8b5a2b', '#5fae3c', '#4b8f2c', '#5fae3c', '#8b5a2b', '#4b8f2c'],
    ['#8b5a2b', '#a06a38', '#8b5a2b', '#6e4520', '#8b5a2b', '#a06a38', '#8b5a2b', '#6e4520'],
    ['#6e4520', '#8b5a2b', '#a06a38', '#8b5a2b', '#6e4520', '#8b5a2b', '#a06a38', '#8b5a2b'],
    ['#8b5a2b', '#6e4520', '#8b5a2b', '#a06a38', '#8b5a2b', '#6e4520', '#8b5a2b', '#6e4520'],
    ['#a06a38', '#8b5a2b', '#6e4520', '#8b5a2b', '#a06a38', '#8b5a2b', '#6e4520', '#8b5a2b'],
    ['#8b5a2b', '#a06a38', '#8b5a2b', '#6e4520', '#8b5a2b', '#8b5a2b', '#a06a38', '#6e4520']
  ];

  ctx.save();
  if (dimmed) ctx.globalAlpha = 0.5;
  roundRectPath(ctx, x, y, size, size, Math.round(size * 0.14));
  ctx.clip();

  const cell = size / 8;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      ctx.fillStyle = grid[row][col];
      ctx.fillRect(x + col * cell, y + row * cell, Math.ceil(cell), Math.ceil(cell));
    }
  }
  ctx.restore();
}

/**
 * Disegna la favicon reale del server (se presente) o il blocco d'erba Minecraft
 */
async function drawServerIcon(ctx, iconBase64, x, y, size, dimmed = false) {
  if (iconBase64) {
    try {
      const buf = Buffer.from(iconBase64, 'base64');
      const img = await loadImage(buf);
      ctx.save();
      if (dimmed) ctx.globalAlpha = 0.5;
      roundRectPath(ctx, x, y, size, size, Math.round(size * 0.14));
      ctx.clip();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, x, y, size, size);
      ctx.restore();
      return;
    } catch (_) {
      // Fallback su grass block
    }
  }
  drawGrassBlockIcon(ctx, x, y, size, dimmed);
}

/**
 * Disegna una testa fallback colorata per giocatore se le API avatar non rispondono
 */
function drawFallbackPlayerHead(ctx, username, x, y, size) {
  let hash = 0;
  for (let i = 0; i < username.length; i++) {
    hash = ((hash << 5) - hash) + username.charCodeAt(i);
    hash |= 0;
  }
  const hue = Math.abs(hash) % 360;

  ctx.save();
  roundRectPath(ctx, x, y, size, size, Math.round(size * 0.16));
  ctx.clip();
  ctx.fillStyle = `hsl(${hue}, 55%, 38%)`;
  ctx.fillRect(x, y, size, size);

  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${Math.round(size * 0.48)}px "${FONT_UI}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText((username[0] || '?').toUpperCase(), x + size / 2, y + size / 2 + 1);
  ctx.restore();
}

/**
 * Scarica (con cache 30m) l'immagine 2D helm della skin Minecraft di un giocatore
 */
async function fetchPlayerHeadImage(username) {
  const key = String(username || '').toLowerCase().trim();
  if (!key) return null;

  const now = Date.now();
  const cached = playerHeadCache.get(key);
  if (cached && now < cached.expiresAt) {
    return cached.image;
  }

  const urls = [
    `https://minotar.net/helm/${encodeURIComponent(username)}/64.png`,
    `https://mc-heads.net/avatar/${encodeURIComponent(username)}/64`
  ];

  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1800) });
      if (!res.ok) continue;
      const arrBuf = await res.arrayBuffer();
      const img = await loadImage(Buffer.from(arrBuf));
      playerHeadCache.set(key, { image: img, expiresAt: now + HEAD_CACHE_TTL_MS });

      if (playerHeadCache.size > 300) {
        const firstKey = playerHeadCache.keys().next().value;
        playerHeadCache.delete(firstKey);
      }
      return img;
    } catch (_) {
      // Prova il provider successivo
    }
  }

  // Memorizza negativamente per breve tempo (2 min) per non bloccare render successivi
  playerHeadCache.set(key, { image: null, expiresAt: now + 120000 });
  return null;
}

/**
 * Disegna una testa giocatore (scaricata o fallback) alle coordinate indicate
 */
function drawPlayerHead(ctx, headImg, username, x, y, size, borderColor = 'rgba(255,255,255,0.12)') {
  if (headImg) {
    ctx.save();
    roundRectPath(ctx, x, y, size, size, Math.round(size * 0.16));
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(headImg, x, y, size, size);
    ctx.restore();
  } else {
    drawFallbackPlayerHead(ctx, username, x, y, size);
  }

  if (borderColor) {
    ctx.save();
    roundRectPath(ctx, x, y, size, size, Math.round(size * 0.16));
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }
}

/**
 * Disegna il piccolo marchio esagonale J.A.R.V.I.S. in stile badge
 */
function drawBrandMark(ctx, cx, cy, radius = 14) {
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i - Math.PI / 6;
    const px = cx + radius * Math.cos(angle);
    const py = cy + radius * Math.sin(angle);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  const grad = ctx.createLinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
  grad.addColorStop(0, COLORS.blue);
  grad.addColorStop(1, COLORS.cyan);
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.fillStyle = '#0a0a15';
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.36, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * Disegna una pillola di stato arrotondata (Online / Offline / Spento)
 */
function drawStatusPill(ctx, x, y, online, isOfflineProxy) {
  const label = online ? 'Online' : (isOfflineProxy ? 'Spento' : 'Offline');
  const textColor = online ? COLORS.online : (isOfflineProxy ? COLORS.stopped : COLORS.offline);
  const bgColor = online ? COLORS.onlineBg : (isOfflineProxy ? COLORS.stoppedBg : COLORS.offlineBg);

  ctx.save();
  ctx.font = `bold 18px "${FONT_UI}"`;
  const textW = ctx.measureText(label).width;
  const pillW = textW + 46;
  const pillH = 34;

  roundRectPath(ctx, x, y, pillW, pillH, 17);
  ctx.fillStyle = bgColor;
  ctx.fill();

  // Pallino o anello vuoto
  ctx.beginPath();
  ctx.arc(x + 20, y + pillH / 2, 5.5, 0, Math.PI * 2);
  if (online || !isOfflineProxy) {
    ctx.fillStyle = textColor;
    ctx.fill();
  } else {
    ctx.strokeStyle = textColor;
    ctx.lineWidth = 2.2;
    ctx.stroke();
  }

  ctx.fillStyle = textColor;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + 33, y + pillH / 2 + 0.5);
  ctx.restore();

  return pillW;
}

/**
 * Disegna un indicatore circolare (gauge) stile Falix
 */
function drawGaugeRing(ctx, cx, cy, radius, ratio, strokeColor, centerText, topLabel, subLabel) {
  ctx.save();
  // Traccia di sfondo
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = COLORS.ringTrack;
  ctx.lineWidth = 7;
  ctx.stroke();

  // Arco attivo
  if (ratio > 0) {
    const clamped = Math.max(0.03, Math.min(1, ratio));
    ctx.beginPath();
    ctx.arc(cx, cy, radius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * clamped);
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 7;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  // Testo centrale
  ctx.fillStyle = ratio > 0 || centerText !== '—' ? COLORS.ink : COLORS.muted;
  ctx.font = `bold 19px "${FONT_UI}"`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(centerText, cx, cy + 1);

  // Label superiore/inferiore sotto all'anello
  ctx.fillStyle = COLORS.muted;
  ctx.font = `bold 12px "${FONT_UI}"`;
  ctx.fillText(topLabel, cx, cy + radius + 18);

  if (subLabel) {
    ctx.fillStyle = COLORS.secondary;
    ctx.font = `600 12px "${FONT_UI}"`;
    ctx.fillText(subLabel, cx, cy + radius + 34);
  }
  ctx.restore();
}

/**
 * Genera la Card PNG principale di stato (1100 x 390) in stile Falix
 * @param {Object} serverDoc
 * @param {Object} status
 * @returns {Promise<Buffer>}
 */
async function renderStatusCardPng(serverDoc, status) {
  ensureFontsRegistered();

  const W = 1100;
  const H = 390;
  const FOOTER_H = 58;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // Sfondo principale arrotondato
  ctx.fillStyle = COLORS.cardBg;
  roundRectPath(ctx, 0, 0, W, H, 20);
  ctx.fill();

  // Pre-carica in parallelo le testine dei primi 6 giocatori online
  const opts = serverDoc.options || {};
  const visibleNames = (status.online && opts.showPlayersList !== false)
    ? (status.playersList || []).slice(0, 6)
    : [];
  const headImages = await Promise.all(visibleNames.map(fetchPlayerHeadImage));

  // 1. Icona server (114x114 a sinistra)
  await drawServerIcon(ctx, status.iconBase64, 34, 30, 114, !status.online);

  // 2. Titolo Server + Pillola Stato + Versione/Software
  const showGauges = opts.showGauges !== false;
  const titleMaxW = showGauges ? 570 : 860;
  ctx.fillStyle = COLORS.ink;
  ctx.font = `bold 40px "${FONT_UI}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(fitText(ctx, serverDoc.name || status.host, titleMaxW), 172, 34);

  const pillW = drawStatusPill(ctx, 172, 92, status.online, status.isOfflineProxy);

  if (status.online && opts.showVersion !== false && (status.version || status.software)) {
    const verParts = [];
    if (opts.showSoftware === true && status.software && !String(status.version).toLowerCase().includes(String(status.software).toLowerCase())) {
      verParts.push(status.software);
    }
    if (status.version) verParts.push(status.version);
    const verStr = verParts.join(' ');
    if (verStr) {
      ctx.fillStyle = COLORS.secondary;
      ctx.font = `600 21px "${FONT_UI}"`;
      ctx.textBaseline = 'middle';
      ctx.fillText(fitText(ctx, verStr, titleMaxW - pillW - 18), 172 + pillW + 16, 92 + 17);
    }
  }

  // 3. Gauge Circolari in alto a destra (Slot % e Ping ms reali, o "—" se offline)
  if (showGauges) {
    if (status.online) {
      const slotRatio = status.playersMax > 0 ? status.playersOnline / status.playersMax : 0;
      const slotPct = Math.round(slotRatio * 100);
      const slotColor = slotPct >= 95 ? COLORS.offline : (slotPct >= 75 ? COLORS.warn : COLORS.blue);
      drawGaugeRing(
        ctx,
        890,
        74,
        35,
        slotRatio,
        slotColor,
        `${slotPct}%`,
        'SLOT',
        `${status.playersOnline} / ${status.playersMax}`
      );

      if (opts.showLatency !== false && status.latencyMs !== null && status.latencyMs !== undefined) {
        const ms = status.latencyMs;
        // Normalizza visivamente il ring rispetto a 200ms (più basso è meglio, ring pieno se ottimo)
        const healthRatio = Math.max(0.15, Math.min(1, 1 - (ms / 250)));
        const pingColor = ms <= 70 ? COLORS.online : (ms <= 140 ? COLORS.blue : COLORS.warn);
        const pingQual = ms <= 70 ? 'Ottima' : (ms <= 140 ? 'Buona' : 'Alta');
        drawGaugeRing(ctx, 1005, 74, 35, healthRatio, pingColor, `${ms}ms`, 'PING', pingQual);
      } else {
        drawGaugeRing(ctx, 1005, 74, 35, 0, COLORS.muted, 'N/D', 'PING', 'Protetto');
      }
    } else {
      drawGaugeRing(ctx, 890, 74, 35, 0, COLORS.muted, '—', 'SLOT', 'Offline');
      drawGaugeRing(ctx, 1005, 74, 35, 0, COLORS.muted, '—', 'PING', 'Offline');
    }
  }

  // Linea divisoria sottile sopra riga giocatori
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(34, 174);
  ctx.lineTo(W - 34, 174);
  ctx.stroke();

  // 4. Riga Giocatori + Testine Minecraft + Uptime rilevato
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = COLORS.muted;
  ctx.font = `bold 14px "${FONT_UI}"`;
  ctx.fillText('GIOCATORI', 34, 198);

  if (status.online) {
    ctx.fillStyle = COLORS.ink;
    ctx.font = `bold 44px "${FONT_UI}"`;
    const onStr = String(status.playersOnline);
    ctx.fillText(onStr, 34, 224);
    const onW = ctx.measureText(onStr).width;

    ctx.fillStyle = COLORS.secondary;
    ctx.font = `600 22px "${FONT_UI}"`;
    const maxStr = `/ ${status.playersMax}`;
    ctx.fillText(maxStr, 34 + onW + 6, 242);
    const maxW = ctx.measureText(maxStr).width;

    let headsStartX = Math.max(200, 34 + onW + maxW + 32);

    if (visibleNames.length > 0) {
      const headSize = 48;
      const gap = 10;
      visibleNames.forEach((playerName, idx) => {
        drawPlayerHead(ctx, headImages[idx], playerName, headsStartX + idx * (headSize + gap), 224, headSize);
      });

      const remaining = Math.max(0, status.playersOnline - visibleNames.length);
      if (remaining > 0) {
        const bx = headsStartX + visibleNames.length * (headSize + gap);
        const by = 224;
        ctx.save();
        roundRectPath(ctx, bx, by, headSize, headSize, 8);
        ctx.fillStyle = COLORS.tileBg;
        ctx.fill();
        ctx.strokeStyle = COLORS.tileBorder;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = COLORS.inkSoft;
        ctx.font = `bold 18px "${FONT_UI}"`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`+${remaining}`, bx + headSize / 2, by + headSize / 2);
        ctx.restore();
      }
    } else if (status.playersOnline > 0) {
      ctx.fillStyle = COLORS.secondary;
      ctx.font = `600 18px "${FONT_UI}"`;
      ctx.fillText('Lista nomi nascosta dal server', headsStartX, 240);
    } else {
      ctx.fillStyle = COLORS.muted;
      ctx.font = `500 18px "${FONT_UI}"`;
      ctx.fillText('Nessun giocatore connesso al momento', headsStartX, 240);
    }
  } else {
    ctx.fillStyle = COLORS.ink;
    ctx.font = `bold 44px "${FONT_UI}"`;
    ctx.fillText('0', 34, 224);

    ctx.fillStyle = COLORS.muted;
    ctx.font = `500 19px "${FONT_UI}"`;
    ctx.fillText(
      status.isOfflineProxy ? 'Server in pausa / offline (proxy rilevato)' : 'Avvialo per far entrare i giocatori',
      110,
      240
    );
  }

  // Blocco Uptime / Ultimo stato a destra della riga giocatori
  const lastChange = serverDoc.lastState?.lastStatusChangeAt
    ? new Date(serverDoc.lastState.lastStatusChangeAt).getTime()
    : null;

  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillStyle = COLORS.muted;
  ctx.font = `bold 13px "${FONT_UI}"`;

  if (status.online && lastChange) {
    ctx.fillText('ONLINE DA', W - 36, 206);
    ctx.fillStyle = COLORS.ink;
    ctx.font = `bold 28px "${FONT_UI}"`;
    ctx.fillText(formatUptime(Date.now() - lastChange), W - 36, 230);
  } else {
    ctx.fillText('AGGIORNATO', W - 36, 206);
    ctx.fillStyle = COLORS.inkSoft;
    ctx.font = `600 22px "${FONT_UI}"`;
    const checkDate = new Date(status.retrievedAt || Date.now());
    const hh = String(checkDate.getHours()).padStart(2, '0');
    const mm = String(checkDate.getMinutes()).padStart(2, '0');
    ctx.fillText(`${hh}:${mm}`, W - 36, 234);
  }

  // 5. Barra Footer Scura (#0a0a15) con IP monospace + logo J.A.R.V.I.S.
  const footerY = H - FOOTER_H;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(0, footerY);
  ctx.lineTo(W, footerY);
  ctx.lineTo(W, H - 20);
  ctx.arcTo(W, H, W - 20, H, 20);
  ctx.lineTo(20, H);
  ctx.arcTo(0, H, 0, H - 20, 20);
  ctx.closePath();
  ctx.fillStyle = COLORS.footerBg;
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = COLORS.hairline;
  ctx.beginPath();
  ctx.moveTo(0, footerY);
  ctx.lineTo(W, footerY);
  ctx.stroke();

  ctx.fillStyle = COLORS.inkSoft;
  ctx.font = `bold 19px "${FONT_MONO}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(fitText(ctx, status.address, 650), 34, footerY + FOOTER_H / 2);

  ctx.fillStyle = COLORS.muted;
  ctx.font = `600 16px "${FONT_UI}"`;
  ctx.textAlign = 'right';
  ctx.fillText('J.A.R.V.I.S. • Java', W - 74, footerY + FOOTER_H / 2);
  drawBrandMark(ctx, W - 44, footerY + FOOTER_H / 2, 14);

  // Bordo esterno sottile
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1.5;
  roundRectPath(ctx, 0.75, 0.75, W - 1.5, H - 1.5, 20);
  ctx.stroke();

  return canvas.toBuffer('image/png');
}

/**
 * Genera la Card Griglia 3x3 "Giocatori Online" (1100 x 440) in stile Falix (/players)
 * @param {Object} serverDoc
 * @param {Object} status
 * @returns {Promise<Buffer>}
 */
async function renderPlayersCardPng(serverDoc, status) {
  ensureFontsRegistered();

  const W = 1100;
  const H = 440;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = COLORS.cardBg;
  roundRectPath(ctx, 0, 0, W, H, 20);
  ctx.fill();

  const players = status.online ? (status.playersList || []) : [];
  const totalOnline = status.online ? status.playersOnline : 0;

  // Fino a 8 tile individuali + eventuale 9° tile "+N altri"
  const hasOverflow = totalOnline > 9 || players.length > 9;
  const directCount = hasOverflow ? 8 : Math.min(players.length, 9);
  const headsToLoad = players.slice(0, hasOverflow ? 10 : directCount);
  const headImages = await Promise.all(headsToLoad.map(fetchPlayerHeadImage));

  // Header
  await drawServerIcon(ctx, status.iconBase64, 34, 30, 74, !status.online);

  ctx.fillStyle = COLORS.ink;
  ctx.font = `bold 34px "${FONT_UI}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  const heading = status.online
    ? (totalOnline === 1 ? '1 giocatore online' : `${totalOnline} giocatori online`)
    : 'Server attualmente offline';
  ctx.fillText(heading, 128, 32);

  const subParts = [serverDoc.name || status.host];
  if (status.playersMax > 0) subParts.push(`${status.playersMax} slot`);
  if (status.version) subParts.push(status.version);
  ctx.fillStyle = COLORS.secondary;
  ctx.font = `500 18px "${FONT_UI}"`;
  ctx.fillText(fitText(ctx, subParts.join(' · '), 800), 128, 76);

  drawBrandMark(ctx, W - 46, 54, 15);

  // Griglia 3x3 o avviso vuoto/nascosto
  const gridX = 34;
  const gridY = 132;
  const cols = 3;
  const rows = 3;
  const gapX = 16;
  const gapY = 16;
  const tileW = Math.floor((W - gridX * 2 - gapX * (cols - 1)) / cols);
  const tileH = 82;

  if (!status.online) {
    roundRectPath(ctx, gridX, gridY, W - gridX * 2, 260, 14);
    ctx.fillStyle = COLORS.tileBg;
    ctx.fill();
    ctx.fillStyle = COLORS.secondary;
    ctx.font = `600 22px "${FONT_UI}"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Nessun giocatore online — il server non è raggiungibile.', W / 2, gridY + 130);
  } else if (players.length === 0) {
    roundRectPath(ctx, gridX, gridY, W - gridX * 2, 260, 14);
    ctx.fillStyle = COLORS.tileBg;
    ctx.fill();
    ctx.fillStyle = COLORS.inkSoft;
    ctx.font = `600 21px "${FONT_UI}"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const msg = totalOnline > 0
      ? `${totalOnline} giocatori connessi, ma il server nasconde i nickname pubblici.`
      : 'Nessun giocatore connesso al momento.';
    ctx.fillText(msg, W / 2, gridY + 130);
  } else {
    for (let i = 0; i < directCount; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const tx = gridX + col * (tileW + gapX);
      const ty = gridY + row * (tileH + gapY);

      roundRectPath(ctx, tx, ty, tileW, tileH, 12);
      ctx.fillStyle = COLORS.tileBg;
      ctx.fill();
      ctx.strokeStyle = COLORS.tileBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      drawPlayerHead(ctx, headImages[i], players[i], tx + 16, ty + 17, 48);

      ctx.fillStyle = COLORS.inkSoft;
      ctx.font = `600 20px "${FONT_UI}"`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(fitText(ctx, players[i], tileW - 92), tx + 78, ty + tileH / 2 + 1);
    }

    if (hasOverflow) {
      const i = directCount;
      const col = i % cols;
      const row = Math.floor(i / cols);
      const tx = gridX + col * (tileW + gapX);
      const ty = gridY + row * (tileH + gapY);

      roundRectPath(ctx, tx, ty, tileW, tileH, 12);
      ctx.fillStyle = COLORS.tileBg;
      ctx.fill();
      ctx.strokeStyle = COLORS.tileBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      // Teste sovrapposte stile "+7 altri" di Falix
      const extraImg1 = headImages[8] || headImages[0] || null;
      const extraName1 = players[8] || players[0] || 'Player';
      const extraImg2 = headImages[9] || headImages[1] || null;
      const extraName2 = players[9] || players[1] || 'Player';
      drawPlayerHead(ctx, extraImg1, extraName1, tx + 16, ty + 20, 42);
      drawPlayerHead(ctx, extraImg2, extraName2, tx + 40, ty + 20, 42);

      const remaining = Math.max(1, totalOnline - directCount);
      ctx.fillStyle = COLORS.ink;
      ctx.font = `bold 20px "${FONT_UI}"`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(`+${remaining} altri`, tx + 96, ty + tileH / 2 + 1);
    }
  }

  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1.5;
  roundRectPath(ctx, 0.75, 0.75, W - 1.5, H - 1.5, 20);
  ctx.stroke();

  return canvas.toBuffer('image/png');
}

/**
 * Genera una Card Alert compatta (1100 x 240) per cambio stato Online / Offline
 * @param {Object} serverDoc
 * @param {Object} status
 * @returns {Promise<Buffer>}
 */
async function renderAlertCardPng(serverDoc, status) {
  ensureFontsRegistered();

  const W = 1100;
  const H = 240;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = COLORS.cardBg;
  roundRectPath(ctx, 0, 0, W, H, 20);
  ctx.fill();

  // Banda verticale colorata a sinistra (verde online / rosso offline stile crash card Falix)
  const stripeColor = status.online ? COLORS.online : COLORS.offline;
  ctx.save();
  roundRectPath(ctx, 0, 0, W, H, 20);
  ctx.clip();
  ctx.fillStyle = stripeColor;
  ctx.fillRect(0, 0, 12, H);
  ctx.restore();

  await drawServerIcon(ctx, status.iconBase64, 42, 34, 108, !status.online);

  const serverName = serverDoc.name || status.host;
  const titleText = status.online
    ? `${serverName} è tornato ONLINE!`
    : `${serverName} è andato OFFLINE`;

  ctx.fillStyle = COLORS.ink;
  ctx.font = `bold 36px "${FONT_UI}"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(fitText(ctx, titleText, 880), 174, 38);

  const pillW = drawStatusPill(ctx, 174, 96, status.online, status.isOfflineProxy);

  ctx.fillStyle = COLORS.secondary;
  ctx.font = `500 20px "${FONT_UI}"`;
  ctx.textBaseline = 'middle';
  const detailText = status.online
    ? `${status.playersOnline}/${status.playersMax} giocatori · pronto per connettersi`
    : 'server non raggiungibile · in attesa di riavvio';
  ctx.fillText(detailText, 174 + pillW + 16, 96 + 17);

  // Linea inferiore con indirizzo + versione + logo
  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(42, H - 56);
  ctx.lineTo(W - 34, H - 56);
  ctx.stroke();

  ctx.fillStyle = COLORS.inkSoft;
  ctx.font = `bold 18px "${FONT_MONO}"`;
  ctx.textBaseline = 'middle';
  ctx.fillText(fitText(ctx, `${status.address}${status.version ? '  ·  ' + status.version : ''}`, 820), 42, H - 28);

  drawBrandMark(ctx, W - 44, H - 28, 13);

  ctx.strokeStyle = COLORS.hairline;
  ctx.lineWidth = 1.5;
  roundRectPath(ctx, 0.75, 0.75, W - 1.5, H - 1.5, 20);
  ctx.stroke();

  return canvas.toBuffer('image/png');
}

module.exports = {
  renderStatusCardPng,
  renderPlayersCardPng,
  renderAlertCardPng
};
