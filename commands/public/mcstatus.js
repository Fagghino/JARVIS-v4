/**
 * Comando /mcstatus - Stato Server Minecraft Java Edition (Card Grafiche stile Falix)
 *
 * Mostra Card PNG ad alta risoluzione con stato, gauge reali, volti dei giocatori online,
 * bottoni interattivi ("Indirizzo", "Chi è online", "Aggiorna") ed eventuali link/istruzioni
 * configurati nella Web Dashboard, oppure interroga un indirizzo IP Java manuale.
 */

const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder
} = require('discord.js');
const MinecraftServerModel = require('../../models/MinecraftServer.js');
const { isDBConnected } = require('../../misc/database.js');
const { getGuildConfig } = require('../../utils/guildSettings.js');
const { fetchMinecraftStatus, sanitizeAndValidateTarget } = require('../../utils/minecraftQuery.js');
const {
  buildMinecraftStatusMessage,
  buildPlayersCardMessage,
  buildSummaryEmbed,
  buildStatusCardComponents
} = require('../../misc/minecraftMonitor.js');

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
          showGauges: true,
          detectAternosOffline: true
        },
        board: {}
      };
    };

    // Caso A: Nessun parametro e 0 server configurati
    if (!serverArg && savedServers.length === 0) {
      return interaction.editReply({
        content: '⛏️ Nessun server Minecraft configurato su questo server Discord.\nUn amministratore può aggiungerli dalla **Web Dashboard**, oppure puoi specificare un indirizzo manuale con `/mcstatus server:<indirizzo>`.'
      });
    }

    // Caso B: Più server salvati -> Embed riepilogo + selettore interattivo per aprire la Card PNG del singolo server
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
          .setPlaceholder('Seleziona un server per vedere Card e Giocatori...')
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
          attachments: [],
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
        // I bottoni persistenti mc_btn_* sul server selezionato sono gestiti globalmente da handleMinecraftButtonInteraction
        if (compInt.customId.startsWith('mc_btn_')) return;

        if (compInt.user.id !== interaction.user.id) {
          return compInt.reply({ content: 'Solo chi ha eseguito il comando può usare il selettore.', ephemeral: true });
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
          await compInt.deferUpdate();

          const opts = activeServerDoc.options || {};
          const status = await fetchMinecraftStatus({
            host: activeServerDoc.host,
            port: activeServerDoc.port,
            detectAternosOffline: opts.detectAternosOffline !== false,
            includeLatency: opts.showLatency !== false,
            bypassCache: compInt.customId.startsWith('mc_refresh_')
          });

          const payload = await buildMinecraftStatusMessage(activeServerDoc, status);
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

          return compInt.editReply({
            files: payload.files,
            embeds: payload.embeds,
            attachments: [],
            components: [
              new ActionRowBuilder().addComponents(selectMenu),
              ...payload.components.slice(0, 4)
            ]
          });
        }
      });

      collector.on('end', () => {
        // Mantiene i bottoni persistenti sul server aperto rimuovendo solo il menu selettore scaduto
        if (activeServerDoc) {
          replyMsg.edit({ components: buildStatusCardComponents(activeServerDoc) }).catch(() => {});
        } else {
          replyMsg.edit({ components: [] }).catch(() => {});
        }
      });
      return;
    }

    // Caso C: Server singolo (salvato su DB o indirizzo manuale ad-hoc)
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

      return buildMinecraftStatusMessage(targetDoc, status, {
        ephemeralInteractionId: targetDoc._id ? null : interaction.id
      });
    };

    try {
      const payload = await renderSinglePayload(false);
      const replyMsg = await interaction.editReply(payload);

      // Se è una query ad-hoc (senza _id su DB), gestisce i bottoni locali per 2 minuti
      if (!targetDoc._id) {
        let lastLocalRefresh = 0;
        const collector = replyMsg.createMessageComponentCollector({ time: 120000 });

        collector.on('collect', async (compInt) => {
          if (compInt.customId === `mc_local_addr:${interaction.id}`) {
            const addr = targetDoc.port ? `${targetDoc.host}:${targetDoc.port}` : targetDoc.host;
            const addrEmbed = new EmbedBuilder()
              .setColor(0x3b82f6)
              .setTitle(`Indirizzo di ${targetDoc.name}`)
              .setDescription(`\`\`\`\n${addr}\n\`\`\``);
            return compInt.reply({ embeds: [addrEmbed], ephemeral: true });
          }

          if (compInt.customId === `mc_local_players:${interaction.id}`) {
            await compInt.deferReply({ ephemeral: true });
            const status = await fetchMinecraftStatus({
              host: targetDoc.host,
              port: targetDoc.port,
              detectAternosOffline: true,
              includeLatency: true
            });
            const playersPayload = await buildPlayersCardMessage(targetDoc, status);
            return compInt.editReply(playersPayload);
          }

          if (compInt.customId === `mc_local_refresh:${interaction.id}`) {
            if (compInt.user.id !== interaction.user.id) {
              return compInt.reply({ content: 'Solo chi ha eseguito il comando può aggiornarlo.', ephemeral: true });
            }
            const now = Date.now();
            if (now - lastLocalRefresh < 8000) {
              return compInt.reply({ content: '⏳ Attendi qualche secondo prima di aggiornare di nuovo.', ephemeral: true });
            }
            lastLocalRefresh = now;
            await compInt.deferUpdate();
            const refreshed = await renderSinglePayload(true);
            return compInt.editReply({ ...refreshed, attachments: [] });
          }
        });

        collector.on('end', () => {
          replyMsg.edit({ components: [] }).catch(() => {});
        });
      }
    } catch (err) {
      await interaction.editReply({ content: `❌ Errore durante il controllo del server Minecraft: ${err.message}` });
    }
  }
};
