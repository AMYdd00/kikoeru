const path = require('path');
const express = require('express');
const router = express.Router();
const { param, query } = require('express-validator');
const db = require('../database/db');
const { config } = require('../config');
const normalize = require('./utils/normalize');
const { isValidRequest } = require('./utils/validate');
const { scrapeWorkMemo, fixGBKShiftJISEncodingBug, getTrackList, toTree, ensureIsJsonObject, naturalSortTree, getMaxAudioFileFolderForExtensions, assignImportantPathFlag } = require('../filesystem/utils');
const { idNumberToCode, codeToIdNumber } = require('../filesystem/idConverter');

const PAGE_SIZE = config.pageSize || 12;
const ALLOWED_COVER_TYPES = new Set(['main', 'sam', '240x240', '360x360']);
const ALLOWED_ORDERS = new Set(['release', 'rating', 'dl_count', 'price', 'rate_average_2dp', 'review_count', 'id', 'created_at', 'random', 'betterRandom', 'nsfw']);

function sanitizeOrder(raw) {
  const s = String(raw || 'release');
  return ALLOWED_ORDERS.has(s) ? s : 'release';
}

function sanitizeSort(raw) {
  return String(raw || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
}

function requireAdmin(req, res) {
  if (!config.auth) return true;
  if (req.user && (req.user.group === 'administrator' || req.user.name === 'admin')) return true;
  res.status(403).send({ error: '需要管理员权限' });
  return false;
}

// GET work cover image (strictly whitelist `type` to prevent path traversal)
router.get('/cover/:id',
  param('id').isInt(),
  (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = parseInt(req.params.id || '0', 10);
    const rjcode = idNumberToCode(work_id);
    const rawType = String(req.query.type || 'main');
    const type = ALLOWED_COVER_TYPES.has(rawType) ? rawType : 'main';
    res.sendFile(path.join(config.coverFolderDir, `${rjcode}_img_${type}.jpg`), { maxAge: 7 * 24 * 3600 * 1000 }, (err) => {
      if (err) {
        res.sendFile(path.join(__dirname, '../static/no-image.jpg'), (err2) => {
          if (err2) next(err2);
        });
      }
    });
  }
);

// GET work metadata
router.get('/work/:id',
  param('id').isInt(),
  (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    let username = 'admin';
    if (config.auth) username = req.user.name;
    db.getWorkMetadata(req.params.id, username)
      .then(work => {
        normalize(work);
        res.send(work[0]);
      })
      .catch(err => next(err));
  }
);

router.get('/workInfo/:code',
  param('code').isString(),
  (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const code = req.params.code;
    const id = codeToIdNumber(code);
    let username = 'admin';
    if (config.auth) username = req.user.name;
    db.getWorkMetadata(id, username)
      .then(work => {
        normalize(work);
        res.send(work[0]);
      })
      .catch(err => next(err));
  }
);

// GET track list in work folder
router.get('/tracks/:id',
  param('id').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    try {
      const work = await db.knex('t_work')
        .select('title', 'root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();
      if (!work) {
        return res.status(404).send({ error: '作品不存在' });
      }
      const rootFolder = config.rootFolders.find(rf => rf.name === work.root_folder);
      if (rootFolder) {
        try {
          const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo));
          const tree = toTree(tracks, work.title, work.dir, rootFolder);
          naturalSortTree(tree);
          const pathArr = getMaxAudioFileFolderForExtensions(tree, config.importantWorkTreeOption);
          assignImportantPathFlag(tree, pathArr);
          res.send(tree);
        } catch (err) {
          console.error(err);
          res.status(500).send({ error: '获取文件列表失败，请检查文件是否存在或重新扫描清理' });
        }
      } else {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
      }
    } catch (err) {
      next(err);
    }
  }
);

// GET list of works
router.get('/works',
  query('page').optional({ nullable: true }).isInt(),
  query('order').optional({ nullable: true }).isIn(['release', 'rating', 'dl_count', 'price', 'rate_average_2dp', 'review_count', 'id', 'created_at', 'random', 'betterRandom', 'nsfw']),
  query('sort').optional({ nullable: true }).isIn(['desc', 'asc']),
  query('nsfw').optional({ nullable: true }).isInt().isIn([0, 1, 2]),
  query('seed').optional({ nullable: true }).isInt(),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const currentPage = Math.max(1, parseInt(req.query.page, 10) || 1);
    const order = sanitizeOrder(req.query.order);
    const sort = sanitizeSort(req.query.sort);
    const nsfw = parseInt(req.query.nsfw || '0', 10) || 0;
    const lyric = req.query.lyric || '';
    const offset = (currentPage - 1) * PAGE_SIZE;
    const username = config.auth ? req.user.name : 'admin';
    const shuffleSeed = parseInt(req.query.seed, 10) || 7;

    try {
      const queryFn = () => db.lyricFilter(lyric, db.nsfwFilter(nsfw, db.getWorksBy({ username: username })));
      const totalCount = await db.countQuery(queryFn(), 'id');
      let works = null;
      if (order === 'random') {
        works = await queryFn().offset(offset).limit(PAGE_SIZE).orderBy(db.knex.raw('id % ?', [shuffleSeed]));
      } else if (order === 'betterRandom') {
        works = await queryFn().limit(1).orderBy(db.knex.raw('random()'));
      } else {
        works = await queryFn().offset(offset).limit(PAGE_SIZE).orderBy(order, sort)
          .orderBy([{ column: 'release', order: 'desc' }, { column: 'id', order: 'desc' }]);
      }
      works = normalize(works);
      res.send({
        works,
        pagination: { currentPage, pageSize: PAGE_SIZE, totalCount },
      });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: '服务器错误' });
    }
  }
);

// GET name of a circle/tag/VA
router.get('/:field(circle|tag|va)s/:id',
  param('field').isIn(['circle', 'tag', 'va']),
  (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    return db.getMetadata({ field: req.params.field, id: req.params.id })
      .then(item => {
        if (item) {
          res.send(item);
        } else {
          const errorMessage = {
            circle: `社团${req.params.id}不存在`,
            tag: `标签${req.params.id}不存在`,
            va: `声优${req.params.id}不存在`,
          };
          res.status(404).send({ error: errorMessage[req.params.field] });
        }
      })
      .catch(err => next(err));
  }
);

router.get('/search', async (req, res) => {
  const keyword = req.query.keyword ? String(req.query.keyword).trim() : '';
  const isAdvance = 1 === parseInt(req.query.isAdvance || '0', 10);
  const currentPage = Math.max(1, parseInt(req.query.page, 10) || 1);
  const order = sanitizeOrder(req.query.order);
  const sort = sanitizeSort(req.query.sort);
  const nsfw = parseInt(req.query.nsfw || '0', 10) || 0;
  const lyric = req.query.lyric || '';
  const offset = (currentPage - 1) * PAGE_SIZE;
  const username = config.auth ? req.user.name : 'admin';
  const shuffleSeed = parseInt(req.query.seed, 10) || 7;

  try {
    let queryFn = null;
    if (isAdvance) {
      const conditions = JSON.parse(keyword);
      queryFn = () => db.lyricFilter(lyric, db.nsfwFilter(nsfw, db.advanceSearch(conditions, username)));
    } else {
      queryFn = () => db.lyricFilter(lyric, db.nsfwFilter(nsfw, db.getWorksByKeyWord({ keyword: keyword, username: username })));
    }

    const totalCount = await db.countQuery(queryFn(), 'id');
    let works = null;
    if (order === 'random') {
      works = await queryFn().offset(offset).limit(PAGE_SIZE).orderBy(db.knex.raw('id % ?', [shuffleSeed]));
    } else {
      works = await queryFn().offset(offset).limit(PAGE_SIZE).orderBy(order, sort)
        .orderBy([{ column: 'release', order: 'desc' }, { column: 'id', order: 'desc' }]);
    }
    works = normalize(works);
    res.send({
      works,
      pagination: { currentPage, pageSize: PAGE_SIZE, totalCount },
    });
  } catch (err) {
    console.error(err);
    res.status(500).send({ error: '查询过程中出错' });
  }
});

// GET list of works restricted by circle/tag/VA
router.get('/:field(circle|tag|va)s/:id/works',
  param('field').isIn(['circle', 'tag', 'va']),
  async (req, res) => {
    if (!isValidRequest(req, res)) return;
    const currentPage = Math.max(1, parseInt(req.query.page, 10) || 1);
    const order = sanitizeOrder(req.query.order);
    const sort = sanitizeSort(req.query.sort);
    const nsfw = parseInt(req.query.nsfw || '0', 10) || 0;
    const lyric = req.query.lyric || '';
    const offset = (currentPage - 1) * PAGE_SIZE;
    const username = config.auth ? req.user.name : 'admin';
    const shuffleSeed = parseInt(req.query.seed, 10) || 7;

    try {
      const queryFn = () => db.lyricFilter(lyric, db.nsfwFilter(nsfw, db.getWorksBy({ id: req.params.id, field: req.params.field, username: username })));
      const totalCount = await db.countQuery(queryFn(), 'id');
      let works = null;
      if (order === 'random') {
        works = await queryFn().offset(offset).limit(PAGE_SIZE).orderBy(db.knex.raw('id % ?', [shuffleSeed]));
      } else {
        works = await queryFn().offset(offset).limit(PAGE_SIZE).orderBy(order, sort)
          .orderBy([{ column: 'release', order: 'desc' }, { column: 'id', order: 'desc' }]);
      }
      works = normalize(works);
      res.send({
        works,
        pagination: { currentPage, pageSize: PAGE_SIZE, totalCount },
      });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: '查询过程中出错' });
    }
  }
);

// GET list of circles/tags/VAs
router.get('/:field(circle|tag|va)s/',
  param('field').isIn(['circle', 'tag', 'va']),
  (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const field = req.params.field;
    db.getLabels(field)
      .orderBy('name', 'asc')
      .then(list => res.send(list))
      .catch(err => next(err));
  }
);

router.post('/uncensor/tags', async function(req, res) {
  if (!requireAdmin(req, res)) return;
  await db.uncensorDlsiteTags();
  res.send({ result: 'finished' });
});

// 刷新单个作品文件夹中的文件信息记录
router.post('/work/scan/:id',
  param('id').isInt(),
  async function(req, res) {
    if (!isValidRequest(req, res)) return;
    const work_id = parseInt(req.params.id, 10);
    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'lyric_status', 'memo')
        .where('id', '=', work_id)
        .first();
      if (!work) {
        return res.status(404).send({ error: '作品不存在' });
      }
      const rootFolder = config.rootFolders.find(rf => rf.name === work.root_folder);
      if (!rootFolder) {
        return res.status(500).send({ error: '扫描作品文件失败，没有找到rootFolder: ' + work.root_folder });
      }
      const memo = await scrapeWorkMemo(path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo));
      await db.setWorkMemo(work_id, memo);
      await db.updateWorkLocalLyricStatus(memo.isContainLyric, work.lyric_status, work_id);
      res.send({ memo });
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: '刷新作品本地文件失败' });
    }
  }
);

router.post('/work/fix/gbk/:id',
  param('id').isInt(),
  async (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    try {
      const work = await db.knex('t_work')
        .select('title', 'root_folder', 'dir', 'lyric_status', 'memo')
        .where('id', '=', work_id)
        .first();
      if (!work) {
        return res.status(404).send({ error: '作品不存在' });
      }
      const rootFolder = config.rootFolders.find(rf => rf.name === work.root_folder);
      if (rootFolder) {
        try {
          const workdir = path.join(rootFolder.path, work.dir);
          await fixGBKShiftJISEncodingBug(workdir);
          const memo = await scrapeWorkMemo(path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo));
          await db.setWorkMemo(work_id, memo);
          await db.updateWorkLocalLyricStatus(memo.isContainLyric, work.lyric_status, work_id);
          res.send({ memo });
        } catch (err) {
          console.error(err);
          res.status(500).send({ error: '修复乱码文件夹出现错误' });
        }
      } else {
        res.status(500).send({ error: `找不到文件夹: "${work.root_folder}"，请尝试重启服务器或重新扫描.` });
      }
    } catch (err) {
      console.error(err);
      res.status(500).send({ error: '修复乱码问题失败' });
    }
  }
);

module.exports = router;
