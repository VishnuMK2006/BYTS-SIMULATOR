const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const Device = require('../models/Device');
const Sensor = require('../models/Sensor');
const History = require('../models/History');
const User = require('../models/User');
const { simulationLoop, runSimulationForUser } = require('../sim/cron');

const hashPassword = (password) =>
  crypto.createHash('sha256').update(password).digest('hex');

// Seed baseline devices/sensors/history for a new user (idempotent per user)
const createDefaultAssetsForUser = async (userId) => {
  const defaultDevices = [
    { userId, id: 'light_living', type: 'light', room: 'Living Room', metadata: { is_critical: false, auto_off_timeout: 20, rated_power_kw: 0.06 }, state: { on: true, brightness: 70 } },
    { userId, id: 'light_bedroom', type: 'light', room: 'Bedroom', metadata: { is_critical: false, auto_off_timeout: 15, rated_power_kw: 0.04 }, state: { on: false } },
    { userId, id: 'ac_bedroom', type: 'ac', room: 'Bedroom', metadata: { rated_power_kw: 1.5 }, state: { on: true, mode: 'cool', temp_setpoint: 24 } },
    { userId, id: 'plug_kitchen', type: 'plug', room: 'Kitchen', metadata: { is_critical: true, rated_power_kw: 0.8 }, state: { on: true } }
  ];

  const defaultSensors = [
    { userId, id: 'sensor_power_total', type: 'power_total', room: 'House', value: 2.36, unit: 'kW' },
    { userId, id: 'sensor_temp_living', type: 'temperature', room: 'Living Room', value: 30.2, unit: 'C' },
    { userId, id: 'sensor_temp_bedroom', type: 'temperature', room: 'Bedroom', value: 28.5, unit: 'C' },
    { userId, id: 'sensor_motion_living', type: 'motion', room: 'Living Room', value: false, unit: 'bool' },
    { userId, id: 'sensor_motion_bedroom', type: 'motion', room: 'Bedroom', value: false, unit: 'bool' }
  ];

  const nowIso = new Date().toISOString();
  const defaultHistory = [{
    userId,
    timestamp_iso: nowIso,
    power_total_kw: 2.36,
    avg_temp_c: 29.0,
    mode: 'normal'
  }];

  // Upsert per user to avoid duplicate key errors from legacy indexes
  await Promise.all([
    Device.bulkWrite(defaultDevices.map((doc) => ({
      updateOne: {
        filter: { userId: doc.userId, id: doc.id },
        update: { $setOnInsert: doc },
        upsert: true
      }
    })) ),
    Sensor.bulkWrite(defaultSensors.map((doc) => ({
      updateOne: {
        filter: { userId: doc.userId, id: doc.id },
        update: { $setOnInsert: doc },
        upsert: true
      }
    })) ),
    History.bulkWrite(defaultHistory.map((doc) => ({
      updateOne: {
        filter: { userId: doc.userId, timestamp_iso: doc.timestamp_iso },
        update: { $setOnInsert: doc },
        upsert: true
      }
    })) )
  ]);
};

// ------------ DEVICES ------------

// GET /api/sim/devices - all devices for agent + frontend
router.get('/sim/devices', async (req, res) => {
  try {
    const devices = await Device.find().lean();
    res.json(devices);
  } catch (err) {
    console.error('Error fetching devices:', err);
    res.status(500).json({ error: 'failed_to_fetch_devices' });
  }
});

// POST /api/sim/devices/:device_id - update device.state (agent actions)
router.post('/sim/devices/:device_id', async (req, res) => {
  const { device_id } = req.params;
  const updates = req.body; // e.g. { on: false } or { brightness: 60 }

  try {
    const device = await Device.findOne({ id: device_id });
    if (!device) {
      return res.status(404).json({ success: false, error: 'Device not found' });
    }

    // Merge into existing state
    device.state = { ...device.state.toObject(), ...updates };
    await device.save();

    console.log(`✅ ${device_id} updated:`, device.state);
    res.json({ success: true, device_id, updated_state: device.state });
  } catch (err) {
    console.error('Error updating device state:', err);
    res.status(500).json({ success: false, error: 'failed_to_update_device' });
  }
});

// ------------ SENSORS ------------

// GET /api/sim/sensors - all sensors
router.get('/sim/sensors', async (req, res) => {
  try {
    const sensors = await Sensor.find().lean();
    res.json(sensors);
  } catch (err) {
    console.error('Error fetching sensors:', err);
    res.status(500).json({ error: 'failed_to_fetch_sensors' });
  }
});

// ------------ HISTORY ------------

// GET /api/sim/history?limit=N - latest N history points (oldest -> newest)
router.get('/sim/history', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 50;

    const rows = await History.find()
      .sort({ timestamp_iso: -1 })  // newest first
      .limit(limit)
      .lean();

    res.json(rows.reverse());       // send oldest -> newest
  } catch (err) {
    console.error('Error fetching history:', err);
    res.status(500).json({ error: 'failed_to_fetch_history' });
  }
});

// ------------ USERS ------------

// POST /api/signup - create a user for simulation/testing
router.post('/signup', async (req, res) => {
  const { name, phone, email, password } = req.body || {};

  if (!name || !phone || !email || !password) {
    return res.status(400).json({ success: false, error: 'missing_fields' });
  }

  try {
    const user = await User.create({
      name,
      phone,
      email,
      password: hashPassword(password)
    });

    // Attach default devices, sensors, and initial history for this user
    await createDefaultAssetsForUser(user._id);

    res.status(201).json({
      success: true,
      user: {
        id: user._id,
        name: user.name,
        phone: user.phone,
        email: user.email
      }
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ success: false, error: 'duplicate_email_or_phone' });
    }

    console.error('Error creating user:', err);
    res.status(500).json({ success: false, error: 'failed_to_create_user', message: err.message });
  }
});

// POST /api/login - basic login to enable simulation
router.post('/login', async (req, res) => {
  const { email, password } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ success: false, error: 'missing_fields' });
  }

  try {
    const user = await User.findOne({ email }).lean();
    if (!user) {
      return res.status(401).json({ success: false, error: 'invalid_credentials' });
    }

    const hashed = hashPassword(password);
    if (user.password !== hashed) {
      return res.status(401).json({ success: false, error: 'invalid_credentials' });
    }

    await User.updateOne({ _id: user._id }, { $set: { simulation_enabled: true } });

    res.json({ success: true, userId: user._id });
  } catch (err) {
    console.error('Error during login:', err);
    res.status(500).json({ success: false, error: 'login_failed', message: err.message });
  }
});

// ------------ SIMULATION TRIGGER ------------

// POST /api/sim/run - manually trigger one simulation cycle (optionally for a single user)
router.post('/sim/run', async (req, res) => {
  const userId = req.body?.userId;
  const ticks = Number(req.body?.ticks) || 5;

  try {
    if (userId) {
      await runSimulationForUser(userId, ticks);
      return res.json({ success: true, mode: 'single', userId, ticks });
    }

    const result = await simulationLoop(ticks);
    return res.json({ success: true, mode: 'all', ticks, result });
  } catch (err) {
    console.error('Error running simulation:', err);
    res.status(500).json({ success: false, error: 'failed_to_run_simulation', message: err.message });
  }
});

// ------------ TEST / DEBUG ------------

router.get('/test', (req, res) => {
  res.json({ message: 'API routes working!' });
});

module.exports = router;
