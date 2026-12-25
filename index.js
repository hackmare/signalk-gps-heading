module.exports = function(app) {
  const plugin = {};
  let unsubscribes = [];
  let lastPort = null;
  let lastStbd = null;
  let filtered = null;
  let seenSources = new Set();
  let timer = null;
  let valid = false;
  const RAD = Math.PI / 180;
  const EARTH_RADIUS = 6371008.8;
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const validPosition = p => p && Number.isFinite(p.latitude) &&
    Number.isFinite(p.longitude) && Math.abs(p.latitude) <= 90 &&
    Math.abs(p.longitude) <= 180;
  const wrap = angle => ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);

  function invalidate(message) {
    filtered = null;
    if (valid) {
      valid = false;
      app.handleMessage(SOURCE_LABEL, { updates: [{ values: [
        { path: 'navigation.position', value: null },
        { path: 'navigation.headingTrue', value: null }
      ] }] });
    }
    app.setPluginError(message);
  }

  function fix(delta, now) {
    const timestamp = delta.timestamp == null ? now : Date.parse(delta.timestamp);
    if (!validPosition(delta.value) || !Number.isFinite(timestamp) || timestamp > now + 1000)
      return null;
    return { position: delta.value, timestamp, received: now };
  }

  plugin.id = 'signalk-gps-heading';
  plugin.name = 'GPS-derived heading';
  plugin.description = 'Computes vessel heading and midpoint position from two GPS antennas';

  // Source label for all data this plugin publishes. Used both as the
  // handleMessage source argument and in the feedback-loop guard —
  // these MUST stay identical.
  const SOURCE_LABEL = 'dual-gps';

  const lengthField = (titleStr, descStr, defaultValue, defaultUnit) => ({
    type: 'object',
    title: titleStr,
    description: descStr,
    properties: {
      value: { type: 'number', title: 'Value', default: defaultValue },
      unit:  { type: 'string', title: 'Unit', enum: ['in', 'ft', 'm'], default: defaultUnit }
    }
  });

  plugin.schema = {
    type: 'object',
    properties: {
      portSource: {
        type: 'string',
        title: 'Port antenna $source',
        description: 'SignalK $source string for the port GPS receiver. Verify by expanding the source in Data Browser → navigation.position.',
        default: 'GPS-Primary.GN'
      },
      stbdSource: {
        type: 'string',
        title: 'Starboard antenna $source',
        description: 'SignalK $source string for the starboard GPS receiver.',
        default: 'GPS-Secondary.GN'
      },
      portDistanceFromBow: lengthField(
        'Port antenna: distance aft of bow',
        'Distance from bow stem to port antenna, measured along the fore-aft axis (parallel to centerline).',
        60, 'ft'
      ),
      portDistanceAthwart: lengthField(
        'Port antenna: distance to port of centerline',
        'Perpendicular distance from centerline to port antenna. Always positive.',
        8.5, 'ft'
      ),
      portHeightAboveWaterline: lengthField(
        'Port antenna: height above waterline',
        'Vertical position of port antenna phase center above the static waterline. Currently informational; reserved for future lever-arm correction once IMU attitude data is available.',
        268, 'in'
      ),
      stbdDistanceFromBow: lengthField(
        'Starboard antenna: distance aft of bow',
        'Distance from bow stem to starboard antenna, measured along the fore-aft axis.',
        60, 'ft'
      ),
      stbdDistanceAthwart: lengthField(
        'Starboard antenna: distance to starboard of centerline',
        'Perpendicular distance from centerline to starboard antenna. Always positive.',
        8.0, 'ft'
      ),
      stbdHeightAboveWaterline: lengthField(
        'Starboard antenna: height above waterline',
        'Vertical position of starboard antenna phase center.',
        226, 'in'
      ),
      trimDegrees: {
        type: 'number',
        title: 'Calibration trim (degrees)',
        description: 'Final constant offset applied after geometric correction. Use to absorb residual mounting error and reference-frame offsets. Determined by parking the vessel at a known true bearing and computing (true - reported).',
        default: 0
      },
      filterAlpha: {
        type: 'number',
        title: 'EWMA filter alpha (0-1)',
        description: 'Smoothing factor for heading. Lower = smoother but laggier; higher = more responsive but noisier. 0.15 ≈ 7 sec time constant at 1 Hz.',
        default: 0.15,
        minimum: 0, maximum: 1
      },
      maxFixAgeSeconds: {
        type: 'number', title: 'Maximum fix age (seconds)', default: 5, minimum: 0.1
      },
      maxFixSkewSeconds: {
        type: 'number', title: 'Maximum time difference between fixes (seconds)', default: 1, minimum: 0
      },
      baselineToleranceM: {
        type: 'number', title: 'Maximum antenna separation error (metres)', default: 2, minimum: 0
      }
    }
  };

  function toMeters(m) {
    if (!m || !Number.isFinite(m.value) || m.value < 0) return NaN;
    switch (m.unit) {
      case 'in': return m.value * 0.0254;
      case 'ft': return m.value * 0.3048;
      case 'm':  return m.value;
      default:   return NaN;
    }
  }

  function updateStatus(options) {
    const haveP = lastPort ? 'P' : '-';
    const haveS = lastStbd ? 'S' : '-';
    const sources = [...seenSources].join(', ') || '(none yet)';
    if (lastPort && lastStbd && filtered !== null) {
      app.setPluginStatus(`Heading: ${(filtered * 180/Math.PI).toFixed(1)}° | seen: ${sources}`);
    } else {
      app.setPluginStatus(`Waiting [${haveP}${haveS}] | want: "${options.portSource}", "${options.stbdSource}" | seen: ${sources}`);
    }
  }

  plugin.start = function(options) {
    plugin.stop();
    options = Object.assign({ filterAlpha: 0.15, trimDegrees: 0,
      maxFixAgeSeconds: 5, maxFixSkewSeconds: 1, baselineToleranceM: 2 }, options);
    const lengths = ['portDistanceFromBow','stbdDistanceFromBow','portDistanceAthwart','stbdDistanceAthwart'].map(k => toMeters(options[k]));
    if (!options.portSource || !options.stbdSource || options.portSource === options.stbdSource ||
        options.portSource === SOURCE_LABEL || options.stbdSource === SOURCE_LABEL ||
        lengths.some(n => !Number.isFinite(n)) ||
        Math.hypot(lengths[0] - lengths[1], lengths[2] + lengths[3]) <= 0 ||
        !Number.isFinite(options.trimDegrees) ||
        !Number.isFinite(options.filterAlpha) || options.filterAlpha < 0 || options.filterAlpha > 1 ||
        !Number.isFinite(options.maxFixAgeSeconds) || options.maxFixAgeSeconds <= 0 ||
        !Number.isFinite(options.maxFixSkewSeconds) || options.maxFixSkewSeconds < 0 ||
        !Number.isFinite(options.baselineToleranceM) || options.baselineToleranceM < 0) {
      app.setPluginError('Invalid GPS source, antenna geometry or quality settings');
      return;
    }
    if (typeof app.setDefaultMetadata === 'function') {
      for (const path of ['navigation.position','navigation.headingTrue'])
        app.setDefaultMetadata(path, { timeout: options.maxFixAgeSeconds });
    }
    app.debug(`Starting. portSource="${options.portSource}", stbdSource="${options.stbdSource}"`);
    seenSources = new Set();
    lastPort = lastStbd = filtered = null;

    const bus = app.streambundle.getBus('navigation.position');
    const unsub = bus.onValue((normalizedDelta) => {
      const src = normalizedDelta['$source'];

      // Ignore our own midpoint publication — prevents an infinite feedback loop
      if (src === SOURCE_LABEL) return;

      if (!seenSources.has(src)) {
        seenSources.add(src);
        app.debug(`First time seeing source on navigation.position: "${src}"`);
      }

      // Only recompute when a real GPS source delivered new data
      let updated = false;
      const now = Date.now();
      if (src === options.portSource) {
        lastPort = fix(normalizedDelta, now);
        updated = true;
      } else if (src === options.stbdSource) {
        lastStbd = fix(normalizedDelta, now);
        updated = true;
      }
      if (updated) {
        if (lastPort && lastStbd) computeAndSend(options, now);
        else invalidate('Waiting for valid fixes from both antennas');
      }
    });
    unsubscribes.push(unsub);
    timer = setInterval(() => {
      if (valid && !fresh(options, Date.now())) invalidate('GPS fix expired');
    }, Math.min(1000, options.maxFixAgeSeconds * 1000));
    timer.unref?.();
    updateStatus(options);
  };

  function fresh(options, now) {
    return [lastPort,lastStbd].every(p => p &&
      now - p.timestamp <= options.maxFixAgeSeconds * 1000 &&
      now - p.received <= options.maxFixAgeSeconds * 1000);
  }

  function computeAndSend(options, now) {
    if (!fresh(options, now)) return invalidate('GPS fix expired');
    if (Math.abs(lastPort.timestamp - lastStbd.timestamp) > options.maxFixSkewSeconds * 1000)
      return invalidate('GPS fixes are not time aligned');
    const port = lastPort.position, stbd = lastStbd.position;
    const toRad = d => d * RAD;

    // Earth-frame bearing from port antenna to starboard antenna (CW from north)
    const φ1 = toRad(port.latitude), φ2 = toRad(stbd.latitude);
    const Δλ = toRad(stbd.longitude - port.longitude);
    const y = Math.sin(Δλ) * Math.cos(φ2);
    const x = Math.cos(φ1)*Math.sin(φ2) - Math.sin(φ1)*Math.cos(φ2)*Math.cos(Δλ);
    const bearing = Math.atan2(y, x);

    // Antenna positions in vessel frame, converted to meters
    const portFwd = toMeters(options.portDistanceFromBow);
    const stbdFwd = toMeters(options.stbdDistanceFromBow);
    const portAth = toMeters(options.portDistanceAthwart);
    const stbdAth = toMeters(options.stbdDistanceAthwart);

    // Vector from port to starboard antenna in vessel frame
    const vFwd = portFwd - stbdFwd;
    const vStb = portAth + stbdAth;
    const thetaV = Math.atan2(vStb, vFwd);
    const hav = Math.sin((φ2 - φ1) / 2) ** 2 +
      Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
    const measured = 2 * EARTH_RADIUS * Math.asin(Math.sqrt(clamp(hav, 0, 1)));
    if (measured < 0.01 || Math.abs(measured - Math.hypot(vFwd, vStb)) > options.baselineToleranceM)
      return invalidate('GPS antenna separation inconsistent with configured baseline');

    // Vessel heading
    let heading = bearing - thetaV + toRad(options.trimDegrees);
    heading = ((heading % (2*Math.PI)) + 2*Math.PI) % (2*Math.PI);

    // Circular EWMA filter (sin/cos averaging handles wraparound at 0/2π)
    const α = options.filterAlpha;
    if (filtered === null) {
      filtered = heading;
    } else {
      const sn = α*Math.sin(heading) + (1-α)*Math.sin(filtered);
      const cn = α*Math.cos(heading) + (1-α)*Math.cos(filtered);
      filtered = ((Math.atan2(sn, cn) % (2*Math.PI)) + 2*Math.PI) % (2*Math.PI);
    }

    // Spherical midpoint avoids the antimeridian discontinuity.
    const λ1 = toRad(port.longitude);
    const bx = Math.cos(φ2) * Math.cos(Δλ);
    const by = Math.cos(φ2) * Math.sin(Δλ);
    const midPos = {
      latitude: Math.atan2(Math.sin(φ1) + Math.sin(φ2),
        Math.hypot(Math.cos(φ1) + bx, by)) / RAD,
      longitude: (wrap(λ1 + Math.atan2(by, Math.cos(φ1) + bx) + Math.PI) - Math.PI) / RAD
    };
    if (Number.isFinite(port.altitude) && Number.isFinite(stbd.altitude)) {
      midPos.altitude = (port.altitude + stbd.altitude) / 2;
    }
    valid = true;

    // Single delta carrying both values, published under the SOURCE_LABEL source
    app.handleMessage(SOURCE_LABEL, {
      updates: [{
        values: [
          { path: 'navigation.position', value: midPos },
          { path: 'navigation.headingTrue', value: filtered }
        ]
      }]
    });
    updateStatus(options);
  }

  plugin.stop = function() {
    if (timer !== null) clearInterval(timer);
    timer = null;
    if (valid) invalidate('GPS heading stopped');
    unsubscribes.forEach(f => f());
    unsubscribes = [];
    lastPort = lastStbd = filtered = null;
    seenSources = new Set();
    app.setPluginStatus('Stopped');
  };

  return plugin;
};
