/**
 * Modulo di connessione al Database MongoDB (Mongoose)
 *
 * Gestisce la connessione cloud asincrona per garantire la persistenza dei dati
 * anche su hosting con filesystem volatile come Render Free Tier.
 */

const mongoose = require('mongoose');
const logger = require('../utils/logger');
const { sendStaffAlert } = require('../utils/alertWebhook');

let isConnected = false;
let listenersRegistered = false;
let disconnectAlertTimer = null;
const DISCONNECT_ALERT_DELAY_MS = 15000;

/**
 * Registra i listener sul ciclo di vita della connessione Mongoose (una sola volta)
 */
function registerConnectionListeners() {
  if (listenersRegistered) return;
  listenersRegistered = true;

  mongoose.connection.on('connected', () => {
    isConnected = true;
    if (disconnectAlertTimer) {
      clearTimeout(disconnectAlertTimer);
      disconnectAlertTimer = null;
    }
  });

  mongoose.connection.on('reconnected', () => {
    isConnected = true;
    if (disconnectAlertTimer) {
      clearTimeout(disconnectAlertTimer);
      disconnectAlertTimer = null;
    }
    logger.info('🔄 Riconnessione a MongoDB Atlas ristabilita con successo!');
  });

  mongoose.connection.on('disconnected', () => {
    isConnected = false;
    logger.warn('⚠️ [DB Warning] Connessione a MongoDB Atlas interrotta. Tentativo di riconnessione automatico...');

    if (!disconnectAlertTimer) {
      disconnectAlertTimer = setTimeout(() => {
        disconnectAlertTimer = null;
        if (!isDBConnected()) {
          sendStaffAlert(
            'Disconnessione Database MongoDB',
            'La connessione verso MongoDB Atlas è caduta e non si è ristabilita entro 15 secondi.'
          );
        }
      }, DISCONNECT_ALERT_DELAY_MS);
      if (typeof disconnectAlertTimer.unref === 'function') {
        disconnectAlertTimer.unref();
      }
    }
  });

  mongoose.connection.on('error', (err) => {
    logger.error('❌ [DB Error] Errore connessione MongoDB:', err.message);
  });
}

/**
 * Connette il bot al cluster MongoDB Atlas
 * @returns {Promise<boolean>} Status della connessione
 */
async function connectDB() {
  if (isDBConnected()) return true;

  const mongoURI = process.env.MONGODB_URI;

  if (!mongoURI) {
    logger.warn('⚠️ [DB Warning] MONGODB_URI non è definita nel file config/.env.');
    logger.warn('   Il bot utilizzerà la modalità di compatibilità locale/fallback.');
    return false;
  }

  registerConnectionListeners();

  try {
    await mongoose.connect(mongoURI, {
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
      heartbeatFrequencyMS: 10000,
    });
    isConnected = true;
    logger.info('✅ Connesso con successo a MongoDB Atlas Cloud!');
    return true;
  } catch (error) {
    logger.error('❌ Errore di connessione a MongoDB:', error.message);
    sendStaffAlert('Fallimento Connessione Database (MongoDB)', error);
    return false;
  }
}

/**
 * Restituisce lo stato della connessione DB
 */
function isDBConnected() {
  return isConnected && mongoose.connection.readyState === 1;
}

module.exports = {
  connectDB,
  isDBConnected,
};
