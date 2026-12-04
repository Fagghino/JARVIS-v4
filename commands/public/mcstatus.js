/**
 * Comando /mcstatus - Stato Server Minecraft Java Edition (Multi-Server)
 *
 * Mostra in Embed lo stato online/offline, il numero e i nomi dei giocatori online,
 * versione, MOTD, latenza e icona dei server Minecraft configurati nella Web Dashboard
 * oppure di un server Java specifico indicato dall'utente.
 */

const {
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder
} = require('discord.js');
const MinecraftServerModel = require('../../models/MinecraftServer.js');
const { isDBConnected } = require('../../misc/database.js');
const { getGuildConfig } = require('../../utils/guildSettings.js');
const { fetchMinecraftStatus, sanitizeAndValidateTarget } = require('../../utils/minecraftQuery.js');
const { buildMinecraftStatusEmbed, buildSummaryEmbed } = require('../../misc/minecraftMonitor.js');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('mcstatus')
    .setDescription('Mostra lo stato e i giocatori online di un server Minecraft Java')
    .setDMPermission(false)
    .addStringOption(option =>
      option
        .setName('server')
        .setDescription('Scegli un server salvato o inserisci un indirizzo IP Java (opzionale)')
        .setAutocomplete(true)
        .setRequired(false)
    ),

  async autocomplete(interaction) {
    try {
      const focusedValue = (interaction.options.getFocused() || '').toLowerCase().trim();
      if (!isDBConnected() || !interaction.guildId) {
        return interaction.respond([]);
      }

      const servers = await MinecraftServerModel.find({ guildId: interaction.guildId })
        .select('name host port')
        .lean();

      const filtered = servers
        .filter(s => {
          const addr = s.port ? `${s.host}:${s.port}` : s.host;
          return !focusedValue ||
            s.name.toLowerCase().includes(focusedValue) ||
            addr.toLowerCase().includes(focusedValue);
        })
        .slice(0, 25)
        .map(s => {
          const addr = s.port ? `${s.host}:${s.port}` : s.host;
          const label = `${s.name} (${addr})`.slice(0, 100);
          return { name: label, value: `db:${s._id}` };
        });

      await interaction.respond(filtered);
    } catch (_) {
      await interaction.respond([]).catch(() => {});
    }
  },

  async execute(interaction) {
    if (!interaction.guild) {
      return interaction.reply({ content: '❌ Questo comando può essere usato solo all\'interno di un server.', ephemeral: true });
    }

    const guildConfig = await getGuildConfig(interaction.guildId);
    if (guildConfig?.features?.minecraftEnabled === false) {
      return interaction.reply({
        content: '⚠️ Il modulo **Monitoraggio Minecraft** è attualmente disattivato su questo server.',
        ephemeral: true
      });
    }

    await interaction.deferReply();

    const serverArg = (interaction.options.getString('server') || '').trim();
    const savedServers = isDBConnected()
      ? await MinecraftServerModel.find({ guildId: interaction.guildId }).lean()
      : [];

    // Helper per trovare un server configurato a partire dall'argomento
    const resolveTargetDoc = () => {
      if (!serverArg) {
        return savedServers.length === 1 ? savedServers[0] : null;
      }
      if (serverArg.startsWith('db:')) {
        const id = serverArg.slice(3);
        return savedServers.find(s => String(s._id) === id) || null;
      }
      const byName = savedServers.find(s => s.name.toLowerCase() === serverArg.toLowerCase());
      if (byName) return byName;

      // Altrimenti crea un oggetto temporaneo per query manuale ad-hoc
      const check = sanitizeAndValidateTarget(serverArg);
      if (!check.valid) return { invalidError: check.error };
      return {
        _id: null,
        name: check.host,
        host: check.host,
        port: check.port,
        mode: 'command_only',
        options: {
          showPlayersList: true,
          showMotd: true,
          showVersion: true,
          showSoftware: false,
          showLatency: true,
          detectAternosOffline: true
        }
      };
    };

    // Caso A: Nessun parametro e ci sono 0 server salvati
    if (!serverArg && savedServers.length === 0) {
      return interaction.editReply({
        content: '⛏️ Nessun server Minecraft configurato su questo server Discord.\nUn amministratore può aggiungerli dalla **Web Dashboard**, oppure puoi specificare un indirizzo manuale con `/mcstatus server:<indirizzo>`.'
      });
    }

    // Caso B: Nessun parametro e ci sono PIÙ server configurati -> Embed riepilogativo + Select Menu
    if (!serverArg && savedServers.length > 1) {
      const renderSummaryPayload = async (bypassCache = false) => {
        const results = await Promise.all(
          savedServers.map(async (srv) => {
            try {
              const opts = srv.options || {};
              const status = await fetchMinecraftStatus({
                host: srv.host,
                port: srv.port,
                detectAternosOffline: opts.detectAternosOffline !== false,
                includeLatency: opts.showLatency !== false,
                bypassCache
              });
              return { server: srv, status };
            } catch (err) {
              return { server: srv, status: null, error: err.message };
            }
          })
        );

        const summaryEmbed = buildSummaryEmbed(interaction.guild, results);
        const selectMenu = new StringSelectMenuBuilder()
          .setCustomId(`mc_select_${interaction.id}`)
          .setPlaceholder('Seleziona un server per vedere giocatori e dettagli...')
          .addOptions(
            savedServers.slice(0, 25).map(s => ({
              label: s.name.slice(0, 100),
              description: (s.port ? `${s.host}:${s.port}` : s.host).slice(0, 100),
              value: String(s._id),
              emoji: '⛏️'
            }))
          );

        const refreshBtn = new ButtonBuilder()
          .setCustomId(`mc_refresh_summary_${interaction.id}`)
          .setLabel('Aggiorna Riepilogo')
          .setEmoji('🔄')
          .setStyle(ButtonStyle.Secondary);

        return {
          embeds: [summaryEmbed],
          files: [],
          components: [
            new ActionRowBuilder().addComponents(selectMenu),
            new ActionRowBuilder().addComponents(refreshBtn)
          ]
        };
      };

      const replyMsg = await interaction.editReply(await renderSummaryPayload(false));
      let activeServerDoc = null;
      let lastManualRefresh = 0;

      const collector = replyMsg.createMessageComponentCollector({ time: 120000 });
      collector.on('collect', async (compInt) => {
        if (compInt.user.id !== interaction.user.id) {
          return compInt.reply({ content: 'Solo chi ha eseguito il comando può interagire con questo menu.', ephemeral: true });
        }

        const now = Date.now();
        if (now - lastManualRefresh < 8000 && compInt.customId.startsWith('mc_refresh_')) {
          return compInt.reply({ content: '⏳ Attendi qualche secondo prima di aggiornare nuovamente.', ephemeral: true });
        }

        if (compInt.customId === `mc_select_${interaction.id}`) {
          const pickedId = compInt.values[0];
          if (pickedId === '__summary__') {
            activeServerDoc = null;
            return compInt.update(await renderSummaryPayload(false));
          }
          const srvDoc = savedServers.find(s => String(s._id) === pickedId);
          if (!srvDoc) return compInt.reply({ content: '❌ Server non trovato.', ephemeral: true });
          activeServerDoc = srvDoc;
        } else if (compInt.customId === `mc_refresh_summary_${interaction.id}`) {
          lastManualRefresh = now;
          if (!activeServerDoc) {
            return compInt.update(await renderSummaryPayload(true));
          }
        }

        if (activeServerDoc) {
          lastManualRefresh = now;
          const opts = activeServerDoc.options || {};
          const status = await fetchMinecraftStatus({
            host: activeServerDoc.host,
            port: activeServerDoc.port,
            detectAternosOffline: opts.detectAternosOffline !== false,
            includeLatency: opts.showLatency !== false,
            bypassCache: compInt.customId.startsWith('mc_refresh_')
          });

          const { embed, files } = buildMinecraftStatusEmbed(activeServerDoc, status, { useAttachment: true });
          const selectMenu = new StringSelectMenuBuilder()
            .setCustomId(`mc_select_${interaction.id}`)
            .setPlaceholder(`Selezionato: ${activeServerDoc.name}`)
            .addOptions([
              { label: 'Torna al Riepilogo', description: 'Mostra tutti i server', value: '__summary__', emoji: '📋' },
              ...savedServers.slice(0, 24).map(s => ({
                label: s.name.slice(0, 100),
                description: (s.port ? `${s.host}:${s.port}` : s.host).slice(0, 100),
                value: String(s._id),
                emoji: '⛏️'
              }))
            ]);

          const refreshBtn = new ButtonBuilder()
            .setCustomId(`mc_refresh_summary_${interaction.id}`)
            .setLabel('Aggiorna')
            .setEmoji('🔄')
            .setStyle(ButtonStyle.Secondary);

          return compInt.update({
            embeds: [embed],
            files,
            components: [
              new ActionRowBuilder().addComponents(selectMenu),
              new ActionRowBuilder().addComponents(refreshBtn)
            ]
          });
        }
      });

      collector.on('end', () => {
        replyMsg.edit({ components: [] }).catch(() => {});
      });
      return;
    }

    // Caso C: Server singolo (selezionato da autocomplete, unico salvato o indirizzo manuale)
    const targetDoc = resolveTargetDoc();
    if (!targetDoc) {
      return interaction.editReply({ content: '❌ Server Minecraft non trovato tra quelli configurati.' });
    }
    if (targetDoc.invalidError) {
      return interaction.editReply({ content: `❌ ${targetDoc.invalidError}` });
    }

    const renderSinglePayload = async (bypassCache = false) => {
      const opts = targetDoc.options || {};
      const status = await fetchMinecraftStatus({
        host: targetDoc.host,
        port: targetDoc.port,
        detectAternosOffline: opts.detectAternosOffline !== false,
        includeLatency: opts.showLatency !== false,
        bypassCache
      });

      const { embed, files } = buildMinecraftStatusEmbed(targetDoc, status, { useAttachment: true });
      const refreshBtn = new ButtonBuilder()
        .setCustomId(`mc_refresh_${interaction.id}`)
        .setLabel('Aggiorna')
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Secondary);

      return {
        embeds: [embed],
        files,
        components: [new ActionRowBuilder().addComponents(refreshBtn)]
      };
    };

    try {
      const replyMsg = await interaction.editReply(await renderSinglePayload(false));
      let lastRefresh = 0;

      const collector = replyMsg.createMessageComponentCollector({ time: 120000 });
      collector.on('collect', async (compInt) => {
        if (compInt.user.id !== interaction.user.id) {
          return compInt.reply({ content: 'Solo chi ha eseguito il comando può aggiornarlo.', ephemeral: true });
        }
        const now = Date.now();
        if (now - lastRefresh < 8000) {
          return compInt.reply({ content: '⏳ Attendi qualche secondo prima di aggiornare di nuovo.', ephemeral: true });
        }
        lastRefresh = now;

        try {
          await compInt.update(await renderSinglePayload(true));
        } catch (err) {
          await compInt.reply({ content: `❌ Impossibile aggiornare: ${err.message}`, ephemeral: true }).catch(() => {});
        }
      });

      collector.on('end', () => {
        replyMsg.edit({ components: [] }).catch(() => {});
      });
    } catch (err) {
      await interaction.editReply({ content: `❌ Errore durante il controllo del server Minecraft: ${err.message}` });
    }
  }
};
