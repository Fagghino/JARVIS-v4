const mongoose = require('mongoose');

const minecraftServerSchema = new mongoose.Schema({
  guildId: { type: String, required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 64 },
  host: { type: String, required: true, trim: true, lowercase: true, maxlength: 253 },
  port: { type: Number, default: null, min: 1, max: 65535 },
  channelId: { type: String, default: '' },
  messageId: { type: String, default: '' },
  alertRoleId: { type: String, default: '' },
  mode: {
    type: String,
    enum: ['live_embed', 'status_alerts', 'both', 'command_only'],
    default: 'live_embed'
  },
  options: {
    showPlayersList: { type: Boolean, default: true },
    showMotd: { type: Boolean, default: true },
    showVersion: { type: Boolean, default: true },
    showSoftware: { type: Boolean, default: false },
    showLatency: { type: Boolean, default: true },
    showGauges: { type: Boolean, default: true },
    detectAternosOffline: { type: Boolean, default: true }
  },
  board: {
    title: { type: String, default: '', trim: true, maxlength: 120 },
    description: { type: String, default: '', trim: true, maxlength: 1000 },
    howToJoinText: { type: String, default: '', trim: true, maxlength: 1000 },
    links: {
      websiteUrl: { type: String, default: '', trim: true, maxlength: 300 },
      storeUrl: { type: String, default: '', trim: true, maxlength: 300 },
      voteUrl: { type: String, default: '', trim: true, maxlength: 300 },
      mapUrl: { type: String, default: '', trim: true, maxlength: 300 }
    }
  },
  enabled: { type: Boolean, default: true },
  lastState: {
    isOnline: { type: Boolean, default: null },
    playersOnline: { type: Number, default: 0 },
    playersMax: { type: Number, default: 0 },
    playerNames: { type: [String], default: [] },
    lastHash: { type: String, default: '' },
    lastCheckedAt: { type: Date, default: null },
    lastStatusChangeAt: { type: Date, default: null }
  }
}, { timestamps: true });

minecraftServerSchema.index({ enabled: 1, mode: 1 });

module.exports = mongoose.model('MinecraftServer', minecraftServerSchema);
