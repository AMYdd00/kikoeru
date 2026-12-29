const express = require('express');
const { check, validationResult } = require('express-validator');
const expressJwt = require('express-jwt');

const { signToken, md5 } = require('../auth/utils');
const db = require('../database/db');
const { config } = require('../config');

const router = express.Router();

const SAFE_USERNAME_RE = /^[^\u0000-\u001f\u007f<>"'`\\]+$/;

function sendValidationError(res, errors) {
  const arr = errors.array();
  const firstMsg = (arr[0] && arr[0].msg) || '输入格式不合法';
  return res.status(422).send({ error: firstMsg, errors: arr });
}

// 用户登录（兼容已存在的短用户名如 2~4 位账号，统一校验非空且最长 64 位）
router.post('/me', [
  check('name')
    .isString()
    .trim()
    .isLength({ min: 1, max: 64 })
    .withMessage('请输入用户名（1~64 个字符）'),
  check('password')
    .isString()
    .isLength({ min: 1, max: 128 })
    .withMessage('请输入密码'),
], (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return sendValidationError(res, errors);
  }

  const name = String(req.body.name || '').trim();
  const password = String(req.body.password || '');

  db.knex('t_user')
    .where('name', '=', name)
    .andWhere('password', '=', md5(password))
    .first()
    .then((user) => {
      if (!user) {
        res.set('WWW-Authenticate', 'Bearer realm="Authorization Required"');
        res.status(401).send({ error: '用户名或密码错误.' });
      } else {
        const token = signToken(user);
        res.send({ token });
      }
    })
    .catch((err) => {
      console.error(err);
      res.status(500).send({ error: '服务器错误' });
    });
});

// 用户注册（用户名 2~32 位且禁止特殊危险字符，密码 3~64 位，与登录及后台创建完全一致）
router.post('/register', [
  check('name')
    .isString()
    .trim()
    .isLength({ min: 2, max: 32 })
    .withMessage('用户名长度需为 2~32 个字符')
    .matches(SAFE_USERNAME_RE)
    .withMessage('用户名不能包含引号、尖括号等特殊字符'),
  check('password')
    .isString()
    .isLength({ min: 3, max: 64 })
    .withMessage('密码长度至少为 3 个字符（最多 64 个字符）'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return sendValidationError(res, errors);
  }

  const name = String(req.body.name || '').trim();
  const password = String(req.body.password || '');

  try {
    const existing = await db.knex('t_user').where('name', name).first();
    if (existing) {
      return res.status(409).send({ error: '用户名已存在' });
    }

    await db.createUser({
      name,
      password: md5(password),
      group: 'user',
    });

    const token = signToken({ name, group: 'user' });
    res.send({ token, message: '注册成功' });
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: '服务器错误' });
  }
});

if (config.auth) {
  router.get('/me', expressJwt({ secret: config.jwtsecret, algorithms: ['HS256'] }));
}

// 获取用户信息
router.get('/me', (req, res) => {
  const auth = config.auth;
  const user = config.auth
    ? { name: req.user.name, group: req.user.group }
    : { name: 'admin', group: 'administrator' };
  res.send({ user, auth });
});

module.exports = router;
