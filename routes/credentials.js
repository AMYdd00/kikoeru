const express = require('express');
const router = express.Router();
const { check, validationResult } = require('express-validator');
const { md5 } = require('../auth/utils');
const { config } = require('../config');
const db = require('../database/db');

const SAFE_USERNAME_RE = /^[^\u0000-\u001f\u007f<>"'`\\]+$/;

function isAdminReq(req) {
  return !config.auth || (req.user && (req.user.group === 'administrator' || req.user.name === 'admin'));
}

function sendValidationError(res, errors) {
  const arr = errors.array();
  const firstMsg = (arr[0] && arr[0].msg) || '输入格式不合法';
  return res.status(422).send({ error: firstMsg, errors: arr });
}

// 创建一个新用户 (仅管理员拥有权限，长度规则与注册/登录完全统一：用户名 2~32 位，密码 3~64 位)
router.post('/user', [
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
  check('group')
    .custom(value => {
      if (value !== 'user' && value !== 'guest') {
        throw new Error("用户组名称必须为 ['user', 'guest'] 的一个.");
      }
      return true;
    }),
], (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return sendValidationError(res, errors);
  }

  const user = {
    name: String(req.body.name || '').trim(),
    password: String(req.body.password || ''),
    group: req.body.group,
  };

  if (isAdminReq(req)) {
    db.createUser({
      name: user.name,
      password: md5(user.password),
      group: user.group,
    })
      .then(() => res.send({ message: `用户 ${user.name} 创建成功.` }))
      .catch((err) => {
        if (err && err.message && err.message.indexOf('已存在') !== -1) {
          res.status(409).send({ error: err.message });
        } else {
          next(err);
        }
      });
  } else {
    res.status(403).send({ error: '只有管理员账号能创建新用户.' });
  }
});

// 更新用户密码（兼容任意已有短用户名，新密码长度 3~64 位）
router.put('/user', [
  check('name')
    .isString()
    .trim()
    .isLength({ min: 1, max: 64 })
    .withMessage('用户名不能为空'),
  check('newPassword')
    .isString()
    .isLength({ min: 3, max: 64 })
    .withMessage('新密码长度至少为 3 个字符（最多 64 个字符）'),
], (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return sendValidationError(res, errors);
  }

  const user = {
    name: String(req.body.name || '').trim(),
  };
  const newPassword = md5(String(req.body.newPassword || ''));

  if (isAdminReq(req) || (req.user && req.user.name === user.name)) {
    db.updateUserPassword(user, newPassword)
      .then(() => res.send({ message: '密码修改成功.' }))
      .catch((err) => {
        if (err && err.message && err.message.indexOf('用户名错误.') !== -1) {
          res.status(403).send({ error: '用户名错误.' });
        } else {
          next(err);
        }
      });
  } else {
    res.status(403).send({ error: '只能修改自己账号的密码.' });
  }
});

// 删除用户 (仅管理员拥有权限)
router.delete('/user', (req, res, next) => {
  const users = Array.isArray(req.body && req.body.users) ? req.body.users : [];
  if (!users.length) {
    return res.status(400).send({ error: '未指定要删除的用户.' });
  }

  if (isAdminReq(req)) {
    if (!users.find(user => user && user.name === 'admin')) {
      db.deleteUser(users)
        .then(() => {
          res.send({ message: '删除成功.' });
        })
        .catch((err) => {
          next(err);
        });
    } else {
      res.status(403).send({ error: '不能删除内置的管理员账号.' });
    }
  } else {
    res.status(403).send({ error: '只有管理员账号能删除用户.' });
  }
});

// 获取所有用户
router.get('/users', (req, res, next) => {
  if (isAdminReq(req)) {
    db.knex('t_user')
      .select('name', 'group')
      .then((users) => {
        res.send({ users });
      })
      .catch((err) => {
        next(err);
      });
  } else {
    res.status(403).send({ error: '只有管理员账号能浏览用户.' });
  }
});

module.exports = router;
