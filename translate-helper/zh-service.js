'use strict';

// Dedicated HTTP endpoint for the UI's Chinese translation queue. Running it
// as a separate process lets translation code be restarted/upgraded without
// interrupting a long Telegram scan in the main helper.
const port = Number(process.env.KIKOERU_ZH_PORT) || 28904;
const server = require('./server').server;
server.listen(port, '0.0.0.0', function() {
  console.log(new Date().toJSON(), 'zh translation service listening on', port);
});
