const routes = require('./routes');
const expressJwt = require('express-jwt');

const { config } = require('./config');
const { issuer, audience } = require('./auth/utils');

/**
 * Get token from Authorization header, Cookie, or query string.
 */
const getToken = (req) => {
  if (req.headers.authorization && req.headers.authorization.split(' ')[0] === 'Bearer') {
    return req.headers.authorization.split(' ')[1];
  } else if (req.query && req.query.token) {
    return req.query.token;
  }
  return null;
};

module.exports = (app) => {
  if (config.auth) {
    app.use('/api', expressJwt({
      secret: config.jwtsecret,
      audience: audience,
      issuer: issuer,
      getToken,
      algorithms: ['HS256'],
    }).unless({
      path: [
        '/api/auth/me',
        '/api/auth/register',
        '/api/health',
        '/api/helper/api/net-wan',
        '/api/helper/api/net-check',
        '/api/helper/api/net-handoff',
        '/api/helper/api/net-redeem',
        /^\/api\/cover\/.*/,
      ],
    }));
  }

  app.use('/api', routes);
};
