/**
 * Sistema di Monitoraggio Server Minecraft Java (Multi-Server) — Visual Card Style
 *
 * Genera card grafiche PNG in stile moderno (stile Falix), gestisce la Live Card auto-aggiornata
 * con Smart Diffing (rigenera ed edita solo quando cambiano i dati significativi), gestisce i bottoni
 * interattivi persistenti su Discord ("Indirizzo", "Chi è online", "Aggiorna") e invia avvisi di cambio stato.
 */

const {
  EmbedBuilder,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits
} = require('discord.js');
const MinecraftServerModel = require('../models/MinecraftServer.js');
const { getGuildConfig } = require('../utils/guildSettings.js');
const { fetchMinecraftStatus } = require('../utils/minecraftQuery.js');
const {
  renderStatusCardPng,
  renderPlayersCardPng,
  renderAlertCardPng
} = require('../utils/minecraftCardRenderer.js');
const { isDBConnected } = require('./database.js');

const POLL_INTERVAL_MS = 60 * 1000; // Ogni 60 secondi (allineato a TTL mcstatus.io)
const EDIT_DELAY_MS = 1200; // Ritardo tra chiamate Discord per evitare HTTP 429
const BUTTON_REFRESH_COOLDOWN_MS = 10 * 1000;

let monitorInterval = null;
let initialTimeout = null;
let isPollRunning = false;
const refreshCooldownMap = new Map();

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
 * Formatta la lista testuale completa giocatori per il comando/dettaglio (rispettando il limite 1024)
 * @param {Object} status
 * @returns {string}
 */
function formatPlayersTextOverflow(status) {
  if (!status.online) return '';
  const names = status.playersList || [];
  if (names.length <= 9) return '';

  const formatted = [];
  let len = 0;
  for (const name of names) {
    const safe = `\`${escapeDiscordMarkdown(name).replace(/`/g, '')}\``;
    if (len + safe.length + 3 > 860) break;
    formatted.push(safe);
    len += safe.length + 3;
  }

  let text = formatted.join(' • ');
  const hidden = Math.max(0, status.playersOnline - formatted.length);
  if (hidden > 0) {
    text += `\n*... e altri **${hidden}** giocatori online*`;
  }
  return text;
}

/**
 * Calcola un hash deterministico sui dati visuali per evitare edit inutili quando nulla è cambiato
 * (Esclude intenzionalmente latenza esatta e timestamp per evitare spam di edit ogni minuto)
 * @param {Object} serverDoc
 * @param {Object} status
 * @returns {string}
 */
function computeStateHash(serverDoc, status) {
  const opts = serverDoc.options || {};
  const board = serverDoc.board || {};
  const links = board.links || {};
  const parts = [
    serverDoc.name || '',
    serverDoc.channelId || '',
    serverDoc.mode || '',
    opts.showPlayersList !== false ? '1' : '0',
    opts.showMotd !== false ? '1' : '0',
    opts.showVersion !== false ? '1' : '0',
    opts.showSoftware === true ? '1' : '0',
    opts.showGauges !== false ? '1' : '0',
    board.title || '',
    board.description || '',
    board.howToJoinText || '',
    links.websiteUrl || '',
    links.storeUrl || '',
    links.voteUrl || '',
    links.mapUrl || '',
    status.online ? 'ON' : 'OFF',
    status.isOfflineProxy ? 'PROXY' : 'DIRECT',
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
 * Costruisce le righe di Bottoni Interattivi in stile Falix per una Status Card
 * @param {Object} serverDoc
 * @param {string} [ephemeralInteractionId] - Se senza DB _id (query manuale), usa customId locale
 * @returns {ActionRowBuilder[]}
 */
function buildStatusCardComponents(serverDoc, ephemeralInteractionId = null) {
  const rows = [];
  const serverId = serverDoc._id ? String(serverDoc._id) : null;

  const actionRow = new ActionRowBuilder();
  if (serverId) {
    actionRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`mc_btn_addr:${serverId}`)
        .setLabel('Indirizzo')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`mc_btn_players:${serverId}`)
        .setLabel('Chi è online')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`mc_btn_refresh:${serverId}`)
        .setLabel('Aggiorna')
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Secondary)
    );
  } else if (ephemeralInteractionId) {
    actionRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`mc_local_addr:${ephemeralInteractionId}`)
        .setLabel('Indirizzo')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`mc_local_players:${ephemeralInteractionId}`)
        .setLabel('Chi è online')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`mc_local_refresh:${ephemeralInteractionId}`)
        .setLabel('Aggiorna')
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  if (actionRow.components.length > 0) {
    rows.push(actionRow);
  }

  // Seconda riga: Link esterni configurabili (Sito, Negozio, Vota, Mappa)
  const links = serverDoc.board?.links || {};
  const linkButtons = [];
  if (links.websiteUrl) {
    linkButtons.push(new ButtonBuilder().setLabel('Sito').setStyle(ButtonStyle.Link).setURL(links.websiteUrl));
  }
  if (links.storeUrl) {
    linkButtons.push(new ButtonBuilder().setLabel('Negozio').setStyle(ButtonStyle.Link).setURL(links.storeUrl));
  }
  if (links.voteUrl) {
    linkButtons.push(new ButtonBuilder().setLabel('Vota').setStyle(ButtonStyle.Link).setURL(links.voteUrl));
  }
  if (links.mapUrl) {
    linkButtons.push(new ButtonBuilder().setLabel('Mappa').setStyle(ButtonStyle.Link).setURL(links.mapUrl));
  }

  if (linkButtons.length > 0) {
    rows.push(new ActionRowBuilder().addComponents(...linkButtons.slice(0, 5)));
  }

  return rows;
}

/**
 * Costruisce l'intero payload Discord per lo stato (Card PNG + eventuale box Community/MOTD + Bottoni)
 * @param {Object} serverDoc
 * @param {Object} status
 * @param {Object} [options]
 * @param {string} [options.ephemeralInteractionId]
 * @returns {Promise<{ files: AttachmentBuilder[], embeds: EmbedBuilder[], components: ActionRowBuilder[], content?: string }>}
 */
async function buildMinecraftStatusMessage(serverDoc, status, options = {}) {
  const opts = serverDoc.options || {};
  const board = serverDoc.board || {};

  const pngBuffer = await renderStatusCardPng(serverDoc, status);
  const files = [new AttachmentBuilder(pngBuffer, { name: 'mc-status.png' })];
  const embeds = [];

  const hasCustomBoard = Boolean(
    (board.title && board.title.trim()) ||
    (board.description && board.description.trim()) ||
    (board.howToJoinText && board.howToJoinText.trim())
  );
  const hasMotd = status.online && opts.showMotd !== false && Array.isArray(status.motdLines) && status.motdLines.length > 0;

  if (hasCustomBoard || hasMotd) {
    const infoEmbed = new EmbedBuilder()
      .setColor(hasCustomBoard ? 0x3b82f6 : (status.online ? 0x2ecc71 : 0xe74c3c));

    if (board.title && board.title.trim()) {
      infoEmbed.setTitle(board.title.trim().slice(0, 256));
    }

    const descBlocks = [];
    if (board.description && board.description.trim()) {
      descBlocks.push(board.description.trim());
    }
    if (hasMotd) {
      const motdQuote = status.motdLines
        .slice(0, 3)
        .map(line => `> ${escapeDiscordMarkdown(line)}`)
        .join('\n');
      descBlocks.push(motdQuote);
    }
    if (board.howToJoinText && board.howToJoinText.trim()) {
      descBlocks.push(`**Come entrare**\n${board.howToJoinText.trim()}`);
    }

    if (descBlocks.length > 0) {
      infoEmbed.setDescription(descBlocks.join('\n\n').slice(0, 4000));
    }

    const unix = Math.floor((status.retrievedAt || Date.now()) / 1000);
    if (serverDoc.mode === 'live_embed' || serverDoc.mode === 'both') {
      infoEmbed.setFooter({ text: 'Si aggiorna automaticamente ogni minuto' });
      infoEmbed.setTimestamp(new Date(unix * 1000));
    } else {
      infoEmbed.setFooter({ text: 'J.A.R.V.I.S. • Monitoraggio Minecraft Java' });
      infoEmbed.setTimestamp(new Date(unix * 1000));
    }

    embeds.push(infoEmbed);
  }

  const components = buildStatusCardComponents(serverDoc, options.ephemeralInteractionId);

  return {
    files,
    embeds,
    components
  };
}

/**
 * Costruisce il payload con Card Griglia 3x3 "Giocatori Online" (con i volti dei player!)
 * @param {Object} serverDoc
 * @param {Object} status
 * @returns {Promise<{ files: AttachmentBuilder[], embeds: EmbedBuilder[] }>}
 */
async function buildPlayersCardMessage(serverDoc, status) {
  const pngBuffer = await renderPlayersCardPng(serverDoc, status);
  const files = [new AttachmentBuilder(pngBuffer, { name: 'mc-players.png' })];
  const embeds = [];

  const overflowText = formatPlayersTextOverflow(status);
  if (overflowText) {
    const extraEmbed = new EmbedBuilder()
      .setColor(0x3b82f6)
      .setTitle(`📋 Lista completa giocatori — ${serverDoc.name || status.host}`)
      .setDescription(overflowText);
    embeds.push(extraEmbed);
  }

  return { files, embeds };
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
    .setColor(0x3b82f6)
    .setAuthor({
      name: `⛏️ Server Minecraft — ${guild?.name || 'Server'}`,
      iconURL: guildIcon
    })
    .setDescription('Riepilogo in tempo reale di tutti i server Minecraft monitorati. Seleziona un server dal menu sotto per aprire la **Card Grafica completa**.')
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
 * Costruisce il payload grafico di avviso cambio stato Online/Offline con Card PNG Alert
 * @param {Object} serverDoc
 * @param {Object} status
 * @returns {Promise<{ content: string | undefined, files: AttachmentBuilder[], allowedMentions: Object }>}
 */
async function buildStatusAlertPayload(serverDoc, status) {
  const pngBuffer = await renderAlertCardPng(serverDoc, status);
  const files = [new AttachmentBuilder(pngBuffer, { name: 'mc-alert.png' })];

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

  return { content, files, allowedMentions };
}

/**
 * Gestisce i bottoni persistenti sulle Status Card pubblicate in chat (funziona anche dopo riavvii del bot!)
 * @param {import('discord.js').ButtonInteraction} interaction
 */
async function handleMinecraftButtonInteraction(interaction) {
  if (!interaction.isButton() || !interaction.customId.startsWith('mc_btn_')) return false;

  const [action, serverId] = interaction.customId.split(':');
  if (!serverId || !/^[a-f0-9]{24}$/i.test(serverId)) {
    await interaction.reply({ content: '❌ Identificativo server non valido.', ephemeral: true }).catch(() => {});
    return true;
  }

  if (!isDBConnected()) {
    await interaction.reply({ content: '⚠️ Database momentaneamente non disponibile, riprova tra poco.', ephemeral: true }).catch(() => {});
    return true;
  }

  try {
    const serverDoc = await MinecraftServerModel.findOne({ _id: serverId, guildId: interaction.guildId }).lean();
    if (!serverDoc) {
      await interaction.reply({ content: '❌ Questo server Minecraft non è più configurato su questo server Discord.', ephemeral: true });
      return true;
    }

    const opts = serverDoc.options || {};

    // 1. Bottone "Indirizzo"
    if (action === 'mc_btn_addr') {
      const addr = serverDoc.port ? `${serverDoc.host}:${serverDoc.port}` : serverDoc.host;
      const addrEmbed = new EmbedBuilder()
        .setColor(0x3b82f6)
        .setTitle(`Indirizzo di ${serverDoc.name}`)
        .setDescription(`\`\`\`\n${addr}\n\`\`\`Copia l'indirizzo qui sopra e incollalo in **Minecraft Java → Multigiocatore → Aggiungi server**.`)
        .setFooter({ text: 'J.A.R.V.I.S. • Monitoraggio Minecraft Java' });

      await interaction.reply({ embeds: [addrEmbed], ephemeral: true });
      return true;
    }

    // 2. Bottone "Chi è online" -> genera Card Griglia Giocatori con i volti Minecraft
    if (action === 'mc_btn_players') {
      await interaction.deferReply({ ephemeral: true });
      const status = await fetchMinecraftStatus({
        host: serverDoc.host,
        port: serverDoc.port,
        detectAternosOffline: opts.detectAternosOffline !== false,
        includeLatency: opts.showLatency !== false
      });

      const payload = await buildPlayersCardMessage(serverDoc, status);
      await interaction.editReply(payload);
      return true;
    }

    // 3. Bottone "Aggiorna" -> cooldown 10s e aggiorna sul posto la Card PNG
    if (action === 'mc_btn_refresh') {
      const msgKey = interaction.message?.id || serverId;
      const now = Date.now();
      const lastRefresh = refreshCooldownMap.get(msgKey) || 0;
      if (now - lastRefresh < BUTTON_REFRESH_COOLDOWN_MS) {
        const waitSec = Math.ceil((BUTTON_REFRESH_COOLDOWN_MS - (now - lastRefresh)) / 1000);
        await interaction.reply({ content: `⏳ Attendi ancora **${waitSec}s** prima di aggiornare nuovamente.`, ephemeral: true });
        return true;
      }
      refreshCooldownMap.set(msgKey, now);

      await interaction.deferUpdate();

      const status = await fetchMinecraftStatus({
        host: serverDoc.host,
        port: serverDoc.port,
        detectAternosOffline: opts.detectAternosOffline !== false,
        includeLatency: opts.showLatency !== false,
        bypassCache: true
      });

      const payload = await buildMinecraftStatusMessage(serverDoc, status);
      await interaction.editReply({
        files: payload.files,
        embeds: payload.embeds,
        components: payload.components,
        attachments: []
      });

      const newHash = computeStateHash(serverDoc, status);
      await MinecraftServerModel.findByIdAndUpdate(serverDoc._id, {
        $set: {
          'lastState.isOnline': status.online,
          'lastState.playersOnline': status.playersOnline,
          'lastState.playersMax': status.playersMax,
          'lastState.playerNames': status.playersList,
          'lastState.lastHash': newHash,
          'lastState.lastCheckedAt': new Date()
        }
      }).catch(() => {});

      return true;
    }
  } catch (err) {
    console.error(`❌ [MinecraftButton] Errore interazione [${interaction.customId}]:`, err.message);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content: `❌ Errore durante l'operazione: ${err.message}` }).catch(() => {});
    } else {
      await interaction.reply({ content: `❌ Errore: ${err.message}`, ephemeral: true }).catch(() => {});
    }
  }

  return true;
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
    perms.has(PermissionFlagsBits.EmbedLinks) &&
    perms.has(PermissionFlagsBits.AttachFiles)
  );
}

/**
 * Pubblica o aggiorna manualmente la Live Card PNG di un server dalla Dashboard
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
    return { success: false, message: 'Permessi insufficienti sul canale selezionato (mancano ViewChannel, SendMessages, EmbedLinks o AttachFiles).' };
  }

  const opts = serverDoc.options || {};
  const status = prefetchedStatus || await fetchMinecraftStatus({
    host: serverDoc.host,
    port: serverDoc.port,
    detectAternosOffline: opts.detectAternosOffline !== false,
    includeLatency: opts.showLatency !== false,
    bypassCache: true
  });

  const payload = await buildMinecraftStatusMessage(serverDoc, status);
  let updatedMessageId = serverDoc.messageId || '';

  let edited = false;
  if (updatedMessageId) {
    try {
      const existingMsg = await channel.messages.fetch(updatedMessageId);
      if (existingMsg) {
        await existingMsg.edit({
          files: payload.files,
          embeds: payload.embeds,
          components: payload.components,
          attachments: []
        });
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
    const sentMsg = await channel.send({
      files: payload.files,
      embeds: payload.embeds,
      components: payload.components
    });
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
    message: edited ? 'Status Card aggiornata nel canale Discord!' : 'Nuova Status Card pubblicata nel canale Discord!',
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
        if (hasStatusChanged || (prevOnline === null && status.online)) {
          stateUpdates['lastState.lastStatusChangeAt'] = new Date();
          // Assicura che renderStatusCardPng possa mostrare subito il tempo online coerente
          if (!serverDoc.lastState) serverDoc.lastState = {};
          serverDoc.lastState.lastStatusChangeAt = stateUpdates['lastState.lastStatusChangeAt'];
        }

        if (hasStatusChanged && (serverDoc.mode === 'status_alerts' || serverDoc.mode === 'both')) {
          const alertPayload = await buildStatusAlertPayload(serverDoc, status);
          await channel.send({
            content: alertPayload.content,
            files: alertPayload.files,
            allowedMentions: alertPayload.allowedMentions
          }).catch(err => console.warn('⚠️ [MinecraftMonitor] Errore invio alert stato:', err.message));
        }

        // 2. Gestione Live Card auto-aggiornata (solo se hash cambiato o nessun messaggio ancora creato)
        if ((serverDoc.mode === 'live_embed' || serverDoc.mode === 'both') && (prevHash !== newHash || !serverDoc.messageId)) {
          const payload = await buildMinecraftStatusMessage(serverDoc, status);
          let msgId = serverDoc.messageId;
          let updated = false;

          if (msgId) {
            try {
              const existingMsg = await channel.messages.fetch(msgId);
              if (existingMsg) {
                await existingMsg.edit({
                  files: payload.files,
                  embeds: payload.embeds,
                  components: payload.components,
                  attachments: []
                });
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
            const sentMsg = await channel.send({
              files: payload.files,
              embeds: payload.embeds,
              components: payload.components
            }).catch(() => null);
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

  console.log('⛏️ Modulo Monitoraggio Minecraft Java avviato (Card PNG + ciclo ogni 60s).');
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
  handleMinecraftButtonInteraction,
  buildMinecraftStatusMessage,
  buildPlayersCardMessage,
  buildSummaryEmbed,
  buildStatusAlertPayload,
  computeStateHash,
  escapeDiscordMarkdown
};
