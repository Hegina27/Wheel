'use strict';
const { EventEmitter } = require('events');

/* Internal bus: the session service emits "state:<sessionCode>", the SSE route listens. */
const bus = new EventEmitter();
bus.setMaxListeners(0);
module.exports = bus;
