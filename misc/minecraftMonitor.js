/**
 * Sistema di Monitoraggio Server Minecraft Java (Multi-Server)
 *
 * Costruisce gli Embed Discord in stile J.A.R.V.I.S., gestisce la Live Card auto-aggiornata
 * con Smart Diffing (edita solo se cambiano i dati) e invia notifiche di cambio stato Online/Offline.
 */

const { EmbedBuilder, AttachmentBuilder, PermissionFlagsBits } = require('discord.js');
const MinecraftServerModel = require('../models/MinecraftServer.js');
const { getGuildConfig } = require('../utils/guildSettings.js');
const { fetchMinecraftStatus } = require('../utils/minecraftQuery.js');
const { isDBConnected } = require('./database.js');

const POLL_INTERVAL_MS = 60 * 1000; // Ogni 60 secondi (allineato a TTL mcstatus.io)
const EDIT_DELAY_MS = 1200; // Ritardo tra chiamate Discord per evitare HTTP 429

let monitorInterval = null;
let initialTimeout = null;
let isPollRunning = false;

/**
 * Escapa caratteri markdown Discord da stringhe esterne (MOTD, nomi giocatore)
 * @param {string} text
 * @returns {string}
 */
function escapeDiscordMarkdown(text) {
  if (!text) return '';
  return String(text)
    .replace(/([_*~`|\\>])/g, '\\$1')
    .replace(/@(everyone|here)/gi, '@\u200b$1');
}

/**
 * Formatta la lista giocatori rispettando il limite Discord di 1024 caratteri per field
 * @param {Object} status
 * @returns {string}
 */
function formatPlayersListValue(status) {
  if (!status.online) return 'Nessun giocatore connesso.';

  const names = status.playersList || [];
  if (names.length === 0) {
    if (status.playersOnline > 0) {
      return `ℹ️ Sono connessi **${status.playersOnline}** giocatori, ma il server non espone i nickname pubblici.`;
    }
    return 'Nessun giocatore online al momento.';
  }

  const MAX_CHARS = 860;
  const formattedItems = [];
  let currentLen = 0;

  for (const name of names) {
    const safeName = `\`${escapeDiscordMarkdown(name).replace(/`/g, '')}\``;
    const additionLen = formattedItems.length > 0 ? safeName.length + 3 : safeName.length;
    if (currentLen + additionLen > MAX_CHARS) {
      break;
    }
    formattedItems.push(safeName);
    currentLen += additionLen;
  }

  let output = formattedItems.join(' • ');
  const hiddenCount = Math.max(0, status.playersOnline - formattedItems.length);

  if (hiddenCount > 0) {
    output += `\n*... e altri **${hiddenCount}** giocatori online*`;
  }

  return output;
}

/**
 * Calcola un hash deterministico sui dati visuali per evitare edit inutili quando nulla è cambiato
 * (Esclude intenzionalmente latenza e timestamp per evitare spam di edit ogni minuto)
 * @param {Object} serverDoc
 * @param {Object} status
 * @returns {string}
 */
function computeStateHash(serverDoc, status) {
  const opts = serverDoc.options || {};
  const parts = [
    serverDoc.name || '',
    serverDoc.channelId || '',
    serverDoc.mode || '',
    opts.showPlayersList !== false ? '1' : '0',
    opts.showMotd !== false ? '1' : '0',
    opts.showVersion !== false ? '1' : '0',
    opts.showSoftware === true ? '1' : '0',
    status.online ? 'ON' : 'OFF',
    status.playersOnline,
    status.playersMax,
    (status.playersList || []).join(','),
    status.version || '',
    status.software || '',
    (status.motdLines || []).join('|')
  ];
  return parts.join('::');
}

/**
 * Costruisce l'Embed Discord principale dello stato server Minecraft nello stile J.A.R.V.I.S.
 * @param {Object} serverDoc
 * @param {Object} status
 * @param {Object} [buildOpts]
 * @param {boolean} [buildOpts.useAttachment=false] - Se true allega la favicon Base64 come File Attachment
 * @returns {{ embed: EmbedBuilder, files: AttachmentBuilder[] }}
 */
function buildMinecraftStatusEmbed(serverDoc, status, buildOpts = {}) {
  const opts = serverDoc.options || {};
  const useAttachment = Boolean(buildOpts.useAttachment);
  const displayName = serverDoc.name || status.host;
  const files = [];

  const embed = new EmbedBuilder()
    .setColor(status.online ? 0x2ecc71 : 0xe74c3c)
    .setTitle(`⛏️ ${displayName}`)
    .setFooter({ text: 'J.A.R.V.I.S. • Monitoraggio Minecraft Java' })
    .setTimestamp(new Date(status.retrievedAt || Date.now()));

  // Gestione Icona (Thumbnail a destra stile /userinfo e /serverinfo)
  if (status.online) {
    if (useAttachment && status.iconBase64) {
      try {
        const iconBuffer = Buffer.from(status.iconBase64, 'base64');
        files.push(new AttachmentBuilder(iconBuffer, { name: 'mc-server-icon.png' }));
        embed.setThumbnail('attachment://mc-server-icon.png');
      } catch (_) {
        if (status.iconUrl) embed.setThumbnail(status.iconUrl);
      }
    } else if (status.iconUrl) {
      embed.setThumbnail(status.iconUrl);
    }
  }

  // Descrizione: MOTD se online, messaggio di stato se offline
  const unixUpdated = Math.floor((status.retrievedAt || Date.now()) / 1000);
  if (status.online) {
    const descParts = [];
    if (opts.showMotd !== false && status.motdLines && status.motdLines.length > 0) {
      const quotedMotd = status.motdLines
        .slice(0, 3)
        .map(line => `> ${escapeDiscordMarkdown(line)}`)
        .join('\n');
      descParts.push(quotedMotd);
    }
    if (serverDoc.mode === 'live_embed' || serverDoc.mode === 'both') {
      descParts.push(`🔄 Aggiornamento: <t:${unixUpdated}:R>`);
    }
    if (descParts.length > 0) {
      embed.setDescription(descParts.join('\n\n').slice(0, 4000));
    }
  } else {
    const offlineMsg = status.isOfflineProxy
      ? 'ℹ️ Il server risulta spento o in pausa (proxy offline rilevato).'
      : 'ℹ️ Il server è attualmente spento o non raggiungibile.';
    embed.setDescription(`${offlineMsg}\n\n🕒 Ultima verifica: <t:${unixUpdated}:R>`);
  }

  // Campi allineati in stile /serverinfo e /userinfo
  embed.addFields(
    {
      name: status.online ? '🟢 Stato:' : '🔴 Stato:',
      value: status.online ? '**Online**' : '**Offline**',
      inline: true
    },
    {
      name: '👥 Giocatori:',
      value: `**${status.playersOnline}** / **${status.playersMax}**`,
      inline: true
    },
    {
      name: '🌐 Indirizzo:',
      value: `\`${status.address}\``,
      inline: true
    }
  );

  if (status.online) {
    if (opts.showVersion !== false && status.version) {
      embed.addFields({
        name: '🧩 Versione:',
        value: `\`${escapeDiscordMarkdown(status.version).slice(0, 120)}\``,
        inline: true
      });
    }

    if (opts.showLatency !== false && status.latencyMs !== null && status.latencyMs !== undefined) {
      embed.addFields({
        name: '📡 Latenza:',
        value: `\`${status.latencyMs} ms\``,
        inline: true
      });
    }

    if (opts.showSoftware === true && status.software) {
      embed.addFields({
        name: '🛠️ Software:',
        value: `\`${escapeDiscordMarkdown(status.software).slice(0, 100)}\``,
        inline: true
      });
    }

    if (opts.showPlayersList !== false) {
      embed.addFields({
        name: `🧑‍🤝‍🧑 Giocatori Online (${status.playersOnline}):`,
        value: formatPlayersListValue(status),
        inline: false
      });
    }
  }

  return { embed, files };
}

/**
 * Costruisce un Embed di riepilogo multi-server per il comando /mcstatus quando ci sono più server
 * @param {import('discord.js').Guild} guild
 * @param {Array<{ server: Object, status: Object | null, error?: string }>} entries
 * @returns {EmbedBuilder}
 */
function buildSummaryEmbed(guild, entries) {
  const guildIcon = guild?.iconURL({ size: 256 }) || null;
  const embed = new EmbedBuilder()
    .setColor(0x3498db)
    .setAuthor({
      name: `⛏️ Server Minecraft — ${guild?.name || 'Server'}`,
      iconURL: guildIcon
    })
    .setDescription('Riepilogo in tempo reale di tutti i server Minecraft monitorati. Usa il menu sotto o `/mcstatus <server>` per i dettagli completi.')
    .setFooter({ text: 'J.A.R.V.I.S. • Monitoraggio Minecraft Java' })
    .setTimestamp();

  for (const entry of entries.slice(0, 10)) {
    const { server, status, error } = entry;
    const addr = server.port ? `${server.host}:${server.port}` : server.host;
    if (error || !status) {
      embed.addFields({
        name: `⚠️ ${server.name}`,
        value: `Indirizzo: \`${addr}\`\nStato: **Errore verifica**`,
        inline: false
      });
      continue;
    }

    const stateLabel = status.online
      ? `🟢 **Online** (${status.playersOnline}/${status.playersMax})`
      : '🔴 **Offline**';
    const pingLabel = status.online && status.latencyMs !== null ? ` • 📡 ${status.latencyMs}ms` : '';
    const verLabel = status.online && status.version ? ` • 🧩 \`${escapeDiscordMarkdown(status.version)}\`` : '';

    embed.addFields({
      name: `⛏️ ${server.name}`,
      value: `${stateLabel}${verLabel}${pingLabel}\n🌐 Indirizzo: \`${addr}\``,
      inline: false
    });
  }

  return embed;
}

/**
 * Costruisce l'Embed compatto di notifica cambio stato Online/Offline
 * @param {Object} serverDoc
 * @param {Object} status
 * @returns {{ content: string | undefined, embed: EmbedBuilder, allowedMentions: Object }}
 */
function buildStatusAlertPayload(serverDoc, status) {
  const displayName = serverDoc.name || status.host;
  const embed = new EmbedBuilder()
    .setColor(status.online ? 0x2ecc71 : 0xe74c3c)
    .setTitle(status.online ? `🟢 ${displayName} è ora ONLINE!` : `🔴 ${displayName} è andato OFFLINE!`)
    .addFields(
      { name: '🌐 Indirizzo:', value: `\`${status.address}\``, inline: true },
      {
        name: status.online ? '🧩 Versione:' : '🕒 Rilevato:',
        value: status.online && status.version
          ? `\`${escapeDiscordMarkdown(status.version).slice(0, 120)}\``
          : `<t:${Math.floor((status.retrievedAt || Date.now()) / 1000)}:R>`,
        inline: true
      }
    )
    .setFooter({ text: 'J.A.R.V.I.S. • Avviso Stato Server Minecraft' })
    .setTimestamp(new Date(status.retrievedAt || Date.now()));

  if (status.online && status.iconUrl) {
    embed.setThumbnail(status.iconUrl);
  }

  let content = undefined;
  let allowedMentions = { parse: [] };

  if (serverDoc.alertRoleId) {
    if (serverDoc.alertRoleId === 'everyone' || serverDoc.alertRoleId === '@everyone') {
      content = '@everyone';
      allowedMentions = { parse: ['everyone'] };
    } else if (/^\d{15,22}$/.test(serverDoc.alertRoleId)) {
      content = `<@&${serverDoc.alertRoleId}>`;
      allowedMentions = { roles: [serverDoc.alertRoleId] };
    }
  }

  return { content, embed, allowedMentions };
}

/**
 * Verifica i permessi necessari su un canale testuale Discord
 */
function hasChannelSendPermissions(guild, channel) {
  if (!guild || !channel || !channel.isTextBased()) return false;
  const me = guild.members.me;
  if (!me) return false;
  const perms = channel.permissionsFor(me);
  if (!perms) return false;
  return (
    perms.has(PermissionFlagsBits.ViewChannel) &&
    perms.has(PermissionFlagsBits.SendMessages) &&
    perms.has(PermissionFlagsBits.EmbedLinks)
  );
}

/**
 * Pubblica o aggiorna manualmente la Live Card di un server dalla Dashboard o su ripristino
 * @param {import('discord.js').Client} client
 * @param {Object} serverDoc
 * @param {Object} [prefetchedStatus]
 * @returns {Promise<{ success: boolean, message: string, messageId?: string }>}
 */
async function publishServerToChannel(client, serverDoc, prefetchedStatus = null) {
  if (!client || !client.isReady()) {
    return { success: false, message: 'Client Discord non pronto.' };
  }

  const guild = client.guilds.cache.get(serverDoc.guildId);
  if (!guild) {
    return { success: false, message: 'Server Discord non trovato.' };
  }

  if (!serverDoc.channelId) {
    return { success: false, message: 'Nessun canale Discord configurato per questo server Minecraft.' };
  }

  const channel = guild.channels.cache.get(serverDoc.channelId);
  if (!hasChannelSendPermissions(guild, channel)) {
    return { success: false, message: 'Permessi insufficienti sul canale selezionato (mancano ViewChannel, SendMessages o EmbedLinks).' };
  }

  const opts = serverDoc.options || {};
  const status = prefetchedStatus || await fetchMinecraftStatus({
    host: serverDoc.host,
    port: serverDoc.port,
    detectAternosOffline: opts.detectAternosOffline !== false,
    includeLatency: opts.showLatency !== false,
    bypassCache: true
  });

  const { embed } = buildMinecraftStatusEmbed(serverDoc, status, { useAttachment: false });
  let updatedMessageId = serverDoc.messageId || '';

  // Prova a modificare il messaggio live esistente, altrimenti ne crea uno nuovo
  let edited = false;
  if (updatedMessageId) {
    try {
      const existingMsg = await channel.messages.fetch(updatedMessageId);
      if (existingMsg) {
        await existingMsg.edit({ embeds: [embed] });
        edited = true;
      }
    } catch (err) {
      if (err.code !== 10008) {
        console.warn(`⚠️ [MinecraftMonitor] Impossibile modificare messaggio [${updatedMessageId}]:`, err.message);
      }
      updatedMessageId = '';
    }
  }

  if (!edited) {
    const sentMsg = await channel.send({ embeds: [embed] });
    updatedMessageId = sentMsg.id;
  }

  const newHash = computeStateHash(serverDoc, status);

  if (isDBConnected() && serverDoc._id) {
    await MinecraftServerModel.findByIdAndUpdate(serverDoc._id, {
      $set: {
        messageId: updatedMessageId,
        'lastState.isOnline': status.online,
        'lastState.playersOnline': status.playersOnline,
        'lastState.playersMax': status.playersMax,
        'lastState.playerNames': status.playersList,
        'lastState.lastHash': newHash,
        'lastState.lastCheckedAt': new Date()
      }
    }).catch(err => console.error('❌ [MinecraftMonitor] Errore salvataggio snapshot DB:', err.message));
  }

  return {
    success: true,
    message: edited ? 'Embed di stato aggiornato nel canale Discord!' : 'Nuovo Embed di stato pubblicato nel canale Discord!',
    messageId: updatedMessageId
  };
}

/**
 * Esegue un ciclo completo di monitoraggio su tutti i server configurati
 * @param {import('discord.js').Client} client
 */
async function runMonitorTick(client) {
  if (isPollRunning || !client || !client.isReady() || !isDBConnected()) return;
  isPollRunning = true;

  try {
    const servers = await MinecraftServerModel.find({
      enabled: true,
      mode: { $ne: 'command_only' }
    }).lean();

    if (!servers || servers.length === 0) return;

    for (const serverDoc of servers) {
      try {
        const guild = client.guilds.cache.get(serverDoc.guildId);
        if (!guild || !serverDoc.channelId) continue;

        const guildConfig = await getGuildConfig(serverDoc.guildId);
        if (guildConfig?.features?.minecraftEnabled === false) continue;

        const channel = guild.channels.cache.get(serverDoc.channelId);
        if (!hasChannelSendPermissions(guild, channel)) continue;

        const opts = serverDoc.options || {};
        let status;
        try {
          status = await fetchMinecraftStatus({
            host: serverDoc.host,
            port: serverDoc.port,
            detectAternosOffline: opts.detectAternosOffline !== false,
            includeLatency: opts.showLatency !== false
          });
        } catch (queryErr) {
          console.warn(`⚠️ [MinecraftMonitor] Query fallita per [${serverDoc.host}]:`, queryErr.message);
          continue;
        }

        const prevOnline = serverDoc.lastState ? serverDoc.lastState.isOnline : null;
        const prevHash = serverDoc.lastState ? serverDoc.lastState.lastHash : '';
        const newHash = computeStateHash(serverDoc, status);

        const stateUpdates = {
          'lastState.isOnline': status.online,
          'lastState.playersOnline': status.playersOnline,
          'lastState.playersMax': status.playersMax,
          'lastState.playerNames': status.playersList,
          'lastState.lastCheckedAt': new Date()
        };

        // 1. Gestione Avviso Cambio Stato Online <-> Offline (salta se prevOnline === null al primo check)
        const hasStatusChanged = prevOnline !== null && prevOnline !== status.online;
        if (hasStatusChanged) {
          stateUpdates['lastState.lastStatusChangeAt'] = new Date();
          if (serverDoc.mode === 'status_alerts' || serverDoc.mode === 'both') {
            const alertPayload = buildStatusAlertPayload(serverDoc, status);
            await channel.send({
              content: alertPayload.content,
              embeds: [alertPayload.embed],
              allowedMentions: alertPayload.allowedMentions
            }).catch(err => console.warn(`⚠️ [MinecraftMonitor] Errore invio alert stato:`, err.message));
          }
        }

        // 2. Gestione Live Embed auto-aggiornato (solo se hash cambiato o nessun messaggio ancora creato)
        if ((serverDoc.mode === 'live_embed' || serverDoc.mode === 'both') && (prevHash !== newHash || !serverDoc.messageId)) {
          const { embed } = buildMinecraftStatusEmbed(serverDoc, status, { useAttachment: false });
          let msgId = serverDoc.messageId;
          let updated = false;

          if (msgId) {
            try {
              const existingMsg = await channel.messages.fetch(msgId);
              if (existingMsg) {
                await existingMsg.edit({ embeds: [embed] });
                updated = true;
              }
            } catch (err) {
              if (err.code !== 10008) {
                console.warn(`⚠️ [MinecraftMonitor] Errore edit messaggio live [${msgId}]:`, err.message);
              }
              msgId = '';
            }
          }

          if (!updated) {
            const sentMsg = await channel.send({ embeds: [embed] }).catch(() => null);
            if (sentMsg) {
              msgId = sentMsg.id;
              updated = true;
            }
          }

          if (updated) {
            stateUpdates.messageId = msgId;
            stateUpdates['lastState.lastHash'] = newHash;
          }
        } else if (serverDoc.mode === 'status_alerts') {
          stateUpdates['lastState.lastHash'] = newHash;
        }

        await MinecraftServerModel.findByIdAndUpdate(serverDoc._id, { $set: stateUpdates }).catch(() => {});

        // Delay sequenziale per prevenire HTTP 429 su Discord API
        await new Promise(resolve => setTimeout(resolve, EDIT_DELAY_MS));
      } catch (serverErr) {
        console.error(`❌ [MinecraftMonitor] Errore monitoraggio server [${serverDoc._id}]:`, serverErr.message);
      }
    }
  } catch (err) {
    console.error('❌ [MinecraftMonitor] Errore ciclo globale:', err.message);
  } finally {
    isPollRunning = false;
  }
}

/**
 * Avvia lo scheduler di monitoraggio Minecraft in background
 * @param {import('discord.js').Client} client
 */
function startMinecraftMonitor(client) {
  stopMinecraftMonitor();

  initialTimeout = setTimeout(() => {
    runMonitorTick(client);
  }, 15000);
  if (typeof initialTimeout.unref === 'function') initialTimeout.unref();

  monitorInterval = setInterval(() => {
    runMonitorTick(client);
  }, POLL_INTERVAL_MS);
  if (typeof monitorInterval.unref === 'function') monitorInterval.unref();

  console.log('⛏️ Modulo Monitoraggio Minecraft Java avviato (ciclo ogni 60s).');
}

/**
 * Ferma i timer attivi (per shutdown pulito)
 */
function stopMinecraftMonitor() {
  if (initialTimeout) {
    clearTimeout(initialTimeout);
    initialTimeout = null;
  }
  if (monitorInterval) {
    clearInterval(monitorInterval);
    monitorInterval = null;
  }
}

module.exports = {
  startMinecraftMonitor,
  stopMinecraftMonitor,
  runMonitorTick,
  publishServerToChannel,
  buildMinecraftStatusEmbed,
  buildSummaryEmbed,
  buildStatusAlertPayload,
  computeStateHash,
  escapeDiscordMarkdown
};
