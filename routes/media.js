const express = require('express');
const router = express.Router();
const { config } = require('../config');
const db = require('../database/db');
const { param } = require('express-validator');
const fs = require('fs');
const path = require('path');
const jschardet = require('jschardet');
const { getTrackList, supportedMediaExtList, audioLyricMatchLevel, ensureIsJsonObject, formatSeconds, ensureDir, parseSafeInt, asleep } = require('../filesystem/utils');
const { joinFragments } = require('./utils/url')
const { isValidRequest } = require('./utils/validate')
const jimp = require("jimp")
const iconv = require('iconv-lite');
const { parseLrc, parseSrtOrVtt } = require('../filesystem/lyricParser');
const { AILyricTaskStatus } = require('../common');
const audioProcessor = require('../filesystem/audioProcessor');
const { PersistentCache } = require('../utils/PersistentCache');
const { heavyTaskQueue, lightTaskQueue } = require('../utils/TaskQueue');

const supportedLyricExtensions = [".lrc", ".srt", ".vtt"];
const transcodeTaskStatus = new Map(); // 璁板綍棰勮浆鐮佹枃浠惰姹傦紝閬垮厤瀵瑰悓涓€涓枃浠堕噸澶嶈浆鐮?
const lufsCalculateTaskStatus = new Map(); // 璁板綍lufs鍝嶅害鏁版嵁璁＄畻浠诲姟锛岄伩鍏嶅鍚屼竴涓换鍔″弽澶嶈绠楁氮璐圭畻鍔?const lufsPersistentCache = new PersistentCache(config.persistentLUFSCachePath, 500);


// GET (stream) a specific track from work folder
router.get('/stream/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  (req, res, next) => {
    if(!isValidRequest(req, res)) return;

    db.knex('t_work')
      .select('root_folder', 'dir', 'memo')
      .where('id', '=', req.params.id)
      .first()
      .then((work) => {
        const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
        if (rootFolder) {
          getTrackList(req.params.id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
            .then((tracks) => {
              const track = tracks[req.params.index];

              const fileName = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
              const extName = path.extname(fileName).toLocaleLowerCase();
              if (extName === '.txt' || extName === '.lrc') {
                const fileBuffer = fs.readFileSync(fileName);
                const charsetMatch = jschardet.detect(fileBuffer).encoding;
                if (charsetMatch) {
                  res.setHeader('Content-Type', `text/plain; charset=${charsetMatch}`);
                }
              }
              if (extName === '.flac') {
                // iOS涓嶆敮鎸乤udio/x-flac
                res.setHeader('Content-Type', `audio/flac`);
              }

              // Set Content-Type for proper iOS audio handling
              const contentTypeMap = {
                '.mp3': 'audio/mpeg',
                '.wav': 'audio/wav',
                '.ogg': 'audio/ogg',
                '.aac': 'audio/aac',
                '.m4a': 'audio/mp4',
                '.mp4': 'video/mp4',
                '.wma': 'audio/x-ms-wma'
              };
              if (!res.getHeader('Content-Type') && contentTypeMap[extName]) {
                res.setHeader('Content-Type', contentTypeMap[extName]);
              }
              res.setHeader('Accept-Ranges', 'bytes');

              // Offload from express, 302 redirect to a virtual directory in a reverse proxy like Nginx
              // Only redirect media files, not including text files and lrcs because we need charset detection
              // so that the browser properly renders them
              if (config.offloadMedia && extName !== '.txt' && extName !== '.lrc') {
                // Path controlled by config.offloadMedia and config.offloadStreamPath
                // By default: /media/stream/VoiceWork/RJ123456/subdirs/track.mp3
                // If the folder is deeper: /media/stream/VoiceWork/second/RJ123456/subdirs/track.mp3
                const baseUrl = config.offloadStreamPath;
                let offloadUrl = joinFragments(baseUrl, rootFolder.name, work.dir, track.subtitle || '', track.title);
                if (process.platform === 'win32') {
                  offloadUrl = offloadUrl.replace(/\\/g, '/');
                }

                res.redirect(offloadUrl);
              } else {
                // By default, serve file through express
                res.sendFile(fileName, {
                  acceptRanges: true,
                  cacheControl: true,
                  maxAge: '1d',
                  lastModified: true
                });
              }
            })
            .catch(err => next(err));
        } else {
          res.status(500).send({error: `鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.`});
        }
      })
      .catch(err => next(err));
});

router.get('/download/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  (req, res, next) => {
    if(!isValidRequest(req, res)) return;

    db.knex('t_work')
      .select('root_folder', 'dir', 'memo')
      .where('id', '=', req.params.id)
      .first()
      .then((work) => {
        const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
        if (rootFolder) {
          getTrackList(req.params.id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
            .then((tracks) => {
              const track = tracks[req.params.index];

              // Offload from express, 302 redirect to a virtual directory in a reverse proxy like Nginx
              if (config.offloadMedia) {
                // Path controlled by config.offloadMedia and config.offloadDownloadPath
                // By default: /media/download/VoiceWork/RJ123456/subdirs/track.mp3
                // If the folder is deeper: /media/download/VoiceWork/second/RJ123456/subdirs/track.mp3
                const baseUrl = config.offloadDownloadPath;
                let offloadUrl = joinFragments(baseUrl, rootFolder.name, work.dir, track.subtitle || '', track.title);
                if (process.platform === 'win32') {
                  offloadUrl = offloadUrl.replace(/\\/g, '/');
                }

                // Note: you should set 'Content-Disposition: attachment' header in your reverse proxy for the download virtual directory
                // By default the directory is /media/download
                res.redirect(offloadUrl);
              } else {
                // By default, serve file through express
                res.download(path.join(rootFolder.path, work.dir, track.subtitle || '', track.title));
              }
            })
            .catch(err => next(err));
        } else {
          res.status(500).send({error: `鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.`});
        }
      });
});

router.get('/query-lrc/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const track_index = req.params.index;

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.` });
        return;
      }

      const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
      const track = tracks[track_index];
      // const fileLoc = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
      // const fileDir = path.join(rootFolder.path, work.dir, track.subtitle || '');

      console.log("[find-lrc]", track.subtitle, track.title)

      const lyricTracks = tracks.filter((track) => {
        const ext = path.extname(track.title).toLowerCase();
        return supportedLyricExtensions.includes(ext);
      });
      console.log("[find-lrc] tracks: ", lyricTracks)

      const aiLrcTaskList = await db.getTranslateTasks(work_id, null, [AILyricTaskStatus.SUCCESS]);
      const aiLrcTrackList = aiLrcTaskList.map(task => {
        const pp = path.parse(task.audio_path);
        const mockExt = ".lrc";
        return {
          title: pp.base + mockExt, // ai姝岃瘝浠rc涓烘墿灞曞悕
          subtitle: pp.dir,
          hash: `${task.id}`, // 灏唗ask鐨刬d浠庢暟瀛楄浆鎹㈡垚string绫诲瀷锛屽鍏舵爣鍑唗rack涓環ash鐨勫瓧绗︿覆绫诲瀷锛屼緥濡?333333/2"杩欐牱鐨勬櫘閫歵rack瀛楃涓?          ext: mockExt,
          isAI: true,
        };
      });

      const localAndAiTracks = lyricTracks.concat(aiLrcTrackList);

      const fileBasename = path.parse(track.title).name;
      console.log("[find-lrc] fileBasename: ", fileBasename, track.title);
      const matchedTracks = localAndAiTracks.map((lrcTrack) => {
        // 灏嗘瓕璇嶆枃浠跺悕澶勭悊涓€涓嬶紝鍘绘帀鎵╁睍鍚嶏紝浠ュ強鍙兘鐨勯煶棰戞墿灞曞悕锛屾瘮濡?testAudio.mp3.lrc 闇€瑕佸鐞嗘垚 testAudio
        let lyricName = lrcTrack.title;
        lyricName = path.parse(lyricName).name; // 绉婚櫎姝岃瘝鎵╁睍鍚?
        // 灏濊瘯绉婚櫎闊抽鎵╁睍鍚?        const p = path.parse(lyricName);
        if (supportedMediaExtList.includes(p.ext.toLowerCase())) {
          lyricName = p.name;
        }

        let matchLevel = audioLyricMatchLevel(fileBasename, lyricName);
        console.log("[find-lrc] ", fileBasename, lyricName, matchLevel)

        // 姝岃瘝鍜岄煶棰戞枃浠剁殑鏂囦欢澶硅矾寰勪笉鍚岀殑鎯呭喌涓嬶紝matchLeve绋嶅井澧炲姞涓€鐐?        if (lrcTrack.subtitle != track.subtitle) {
          matchLevel += 0.5
        }

        return Object.assign({ matchLevel }, lrcTrack);
      })

      // 鏍规嵁鍖归厤鎺掑悕鎺掑簭锛岃秺鐩镐技matchLeve瓒婂皬
      // 璐熸暟琛ㄧず瀹屽叏涓嶅尮閰嶇殑鏁版嵁锛岃礋鏁扮殑澶у皬娌℃湁浠讳綍鍙傝€冩剰涔夛紝浠呮湁姝ｆ暟鎵嶆湁鎰忎箟
      matchedTracks.sort((la, lb) => la.matchLevel - lb.matchLevel);
      console.log("[find-lrc] matchedTracks: ", matchedTracks)

      res.send({
        result: true,
        lyricList: matchedTracks,
      });
    } catch (err) {
      next(err)
    }
  }
)

// 鏍规嵁query-lrc閫夋嫨鐨勬瓕璇嶏紝杩斿洖瀵瑰簲鐨勬瓕璇嶅唴瀹?router.get('/fetch-lrc/:id/:hash/:ai',
  param('id').isInt(),
  param('hash').isInt(),
  param('ai').isInt(), // 鏄惁鏄痑i姝岃瘝锛? = false锛? = true
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const hash = req.params.hash; // hash鍙互琛ㄧず姝岃瘝鏂囦欢鐨刪ash锛屼篃鍙互鏄痑i缈昏瘧姝岃瘝浠诲姟鐨刬d
    const is_ai_lyric = Number(req.params.ai) == 1

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.` });
        return;
      }

      let fileName = "";
      if (is_ai_lyric) {
        // ai姝岃瘝
        const lyricFolder = config.lyricFolderDir;
        fileName = path.join(lyricFolder, `${hash}.lrc`);
      } else {
        const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
        const track = tracks[hash];
        // 鏈湴鏂囦欢姝岃瘝
        fileName = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
      }

      const fileBuffer = fs.readFileSync(fileName);
      const charsetMatch = jschardet.detect(fileBuffer).encoding;
      const fileContent = iconv.decode(fileBuffer, charsetMatch);

      let lrc = [];
      let extension = path.extname(fileName);
      switch(extension) {
        case ".lrc": 
          lrc = parseLrc(fileContent);
          break;
        case ".srt":
        case ".vtt":
          lrc = parseSrtOrVtt(fileContent);
          break;
        default:
          break;
      }

      res.send({
        result: true,
        message: '鎵惧埌姝岃瘝鏂囦欢',
        hash,
        lyricExtension: extension,
        lrc: lrc,
      }); 
    } catch(e) {
      next(e);
    }
  }
)

router.post('/save-lrc/:id', 
  param('id').isInt(),
  async (req, res, next) => {
    const work_id = req.params.id
    const writePath = req.body.writePath;
    const lyricLines = req.body.lrc;

    if (!writePath.endsWith(".vtt")) {
      res.status(500).send({ error: `鍙兘淇濆瓨vtt鏍煎紡鐨勬瓕璇嶆枃浠讹紝褰撳墠淇濆瓨璺緞鏍煎紡鏃犳晥${writePath}`});
      return;
    }

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.` });
        return;
      }

      const absWorkDir = path.join(rootFolder.path, work.dir);

      const absWritePath = path.join(absWorkDir, writePath);

      // json杞崲鎴恦tt鏍煎紡
      let vtt_content = "WEBVTT\n\n";
      for (let i = 0; i < lyricLines.length; ++i) {
        const oneLyric = lyricLines[i];
        const startMillis = oneLyric.time;
        let endMills = oneLyric.timeEnd >= 0 ? oneLyric.timeEnd : null;
        if (endMills === null) {
          if (i === lyricLines.length - 1) {
            endMills = startMillis + 60 * 1000 * 3600 * 3600;  // 鍔犱笂涓€涓緢闀跨殑鏃堕棿浣滀负鏈熬
          } else {
            endMills = lyricLines[i + 1].time - 1; // 浠ヤ笅涓€鍙ユ瓕璇嶇殑寮€濮嬫椂闂翠綔涓虹粨灏?          }
        }

        const startTs = formatSeconds(startMillis / 1000, true);
        const endTs = formatSeconds(endMills / 1000, true);
        vtt_content += `${startTs} --> ${endTs}\n${oneLyric.text}\n\n`;
      }

      fs.writeFileSync(absWritePath, vtt_content)

      res.send({
        result: true,
      });
    } catch(e) {
      next(e)
    }
  }
)

router.get('/check-lrc/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const track_index = req.params.index;

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.` });
        return;
      }

      const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
      const track = tracks[track_index];
      // const fileLoc = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
      // const fileDir = path.join(rootFolder.path, work.dir, track.subtitle || '');

      console.log("[find-lrc]", track.subtitle, track.title)

      const lyricTracks = tracks.filter((track) => {
        const ext = path.extname(track.title).toLowerCase();
        return supportedLyricExtensions.includes(ext);
      });
      console.log("[find-lrc] tracks: ", lyricTracks)

      const aiLrcTaskList = await db.getTranslateTasks(work_id, null, [AILyricTaskStatus.SUCCESS]);
      const aiLrcTrackList = aiLrcTaskList.map(task => {
        const pp = path.parse(task.audio_path);
        const mockExt = ".lrc";
        return {
          title: pp.base + mockExt, // ai姝岃瘝浠rc涓烘墿灞曞悕
          subtitle: pp.dir,
          hash: `${task.id}`, // 灏唗ask鐨刬d浠庢暟瀛楄浆鎹㈡垚string绫诲瀷锛屽鍏舵爣鍑唗rack涓環ash鐨勫瓧绗︿覆绫诲瀷锛屼緥濡?333333/2"杩欐牱鐨勬櫘閫歵rack瀛楃涓?          ext: mockExt,
          isAI: true,
        };
      });

      const localAndAiTracks = lyricTracks.concat(aiLrcTrackList);

      const fileBasename = path.parse(track.title).name;
      console.log("[find-lrc] fileBasename: ", fileBasename, track.title);
      const matchedTracks = localAndAiTracks.map((lrcTrack) => {
        // 灏嗘瓕璇嶆枃浠跺悕澶勭悊涓€涓嬶紝鍘绘帀鎵╁睍鍚嶏紝浠ュ強鍙兘鐨勯煶棰戞墿灞曞悕锛屾瘮濡?testAudio.mp3.lrc 闇€瑕佸鐞嗘垚 testAudio
        let lyricName = lrcTrack.title;
        lyricName = path.parse(lyricName).name; // 绉婚櫎姝岃瘝鎵╁睍鍚?
        // 灏濊瘯绉婚櫎闊抽鎵╁睍鍚?        const p = path.parse(lyricName);
        if (supportedMediaExtList.includes(p.ext.toLowerCase())) {
          lyricName = p.name;
        }

        let matchLevel = audioLyricMatchLevel(fileBasename, lyricName);
        console.log("[find-lrc] ", fileBasename, lyricName, matchLevel)

        // 姝岃瘝鍜岄煶棰戞枃浠剁殑鏂囦欢澶硅矾寰勪笉鍚岀殑鎯呭喌涓嬶紝matchLeve绋嶅井澧炲姞涓€鐐癸紝澧炲姞鍒嗙搴?        if (lrcTrack.subtitle != track.subtitle) {
          matchLevel += 0.5
        }

        return Object.assign({ matchLevel }, lrcTrack);
      })
      .filter((lrcTrack) => lrcTrack.matchLevel >= 0);

      // 鏍规嵁鍖归厤鎺掑悕鎺掑簭锛岃秺鐩镐技matchLeve瓒婂皬
      matchedTracks.sort((la, lb) => la.matchLevel - lb.matchLevel);
      console.log("[find-lrc] matchedTracks: ", matchedTracks)

      if (matchedTracks.length == 0) {
        res.send({ result: false, message: '涓嶅瓨鍦ㄦ瓕璇嶆枃浠?, hash: '' });
        return;
      }

      // 鎵惧埌鏈€鍖归厤鐨勬瓕璇嶆枃浠讹紝灏濊瘯璇诲彇鍐呭骞剁洿鎺ヨ繑鍥?      const bestLrcTrack = matchedTracks[0];

      let fileName = "";
      if (bestLrcTrack.isAI) {
        // ai姝岃瘝
        const lyricFolder = config.lyricFolderDir;
        fileName = path.join(lyricFolder, `${bestLrcTrack.hash}.lrc`);
      } else {
        // 鏈湴鏂囦欢姝岃瘝
        fileName = path.join(rootFolder.path, work.dir, bestLrcTrack.subtitle || '', bestLrcTrack.title);
      }
      const fileBuffer = fs.readFileSync(fileName);
      const charsetMatch = jschardet.detect(fileBuffer).encoding;
      const fileContent = iconv.decode(fileBuffer, charsetMatch);

      let lrc = [];
      switch(bestLrcTrack.ext) {
        case ".lrc": 
          lrc = parseLrc(fileContent);
          break;
        case ".srt":
        case ".vtt":
          lrc = parseSrtOrVtt(fileContent);
          break;
        default:
          break;
      }

      res.send({
        result: true,
        message: '鎵惧埌姝岃瘝鏂囦欢',
        hash: bestLrcTrack.hash,
        lyricExtension: path.extname(bestLrcTrack.title).toLowerCase(),
        lrc: lrc,
      });

    } catch (err) {
      next(err)
    }
  });

// GET (stream) a specific track from work folder
router.get('/small-img/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res) => {
    if(!isValidRequest(req, res)) return;
    const work = await db.knex('t_work')
      .select('root_folder', 'dir')
      .where('id', '=', req.params.id)
      .first();
    const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
    if (rootFolder) {
      const tracks = await getTrackList(req.params.id, path.join(rootFolder.path, work.dir));
      const track = tracks[req.params.index];
      const fileName = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
      const extName = path.extname(fileName).toLowerCase();
      if ([".jpg", ".png", ".bmp"].includes(extName)) {
        const img = await jimp.read(fileName);
        const scaledBuf = await img.scaleToFit(64, 64).getBufferAsync(jimp.MIME_JPEG);
        res.setHeader('content-type', 'image/jpeg');
        res.send(scaledBuf);
      } else if (".webp" === extName) {
        // jimp 涓嶆敮鎸亀ebp鏍煎紡鐨勫浘鍍忥紝杩欓噷鐩存帴鍙戦€佸師濮嬪浘鍍忔枃浠?        res.sendFile(fileName);
      } else {
        res.status(500).send({error: `鑾峰彇灏忓浘鍍忓け璐ワ紝涓嶆敮鎸佺殑鍥惧儚鏍煎紡"${extName}"`});
      }
    } else {
      res.status(500).send({error: `鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.`});
    }
});

// 鏈嶅姟鍣ㄨ浆鐮佺殑閫氱敤澶勭悊閫昏緫
// 濡傛灉瀵瑰簲鏂囦欢鐨勮浆鐮佷换鍔″皻鏈畬鎴愶紝鍒欑珛鍗冲紑濮嬭浆鐮侊紝杞爜缁撴潫鍚庤繑鍥烇紝杩斿洖杞爜杈撳嚭鏂囦欢璺緞锛?//    濡傛灉宸茬粡杞爜瀹屾垚锛屽垯绔嬪嵆杩斿洖杞爜杈撳嚭鏂囦欢璺緞
// 鏈枃浠朵笉璐熻矗澶勭悊
// 杩斿洖涓€涓彲浠ヨ鍙戦€佺殑鏈湴鏂囦欢璺緞
// 濡傛灉readOnly == true锛屾爣璇嗕粎妫€鏌ヨ浆鐮佹枃浠舵槸鍚﹀瓨鍦紝濡傛灉瀛樺湪锛岃繑鍥炶浆鐮佹枃浠剁殑璺緞锛屽鏋滀笉瀛樺湪锛屽垯鎶涘紓甯?async function doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate, readOnly=false) {
  const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  const work = await db.knex('t_work')
    .select('root_folder', 'dir', 'memo')
    .where('id', '=', workId)
    .first();

  const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
  if (!rootFolder) {
    throw new Error(`鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.`);
  }
  const tracks = await getTrackList(workId, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
  const track = tracks[hashIndex];

  const fileFullPath = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);
  const extName = path.extname(fileFullPath).toLocaleLowerCase();
  if (!supportedMediaExtList.includes(extName)) {
    throw new Error(`Unsupported media type`)
  }

  const transcodePath = audioProcessor.genTranscodeOutputPath(workId, hashIndex, targetBitRate, config.transcodeFolderDir);
  const transcodeTempPath = audioProcessor.genTranscodeTempOutputPath(config.transcodeTempFolderDir);

  const transcodeResultAlreadyExists = fs.existsSync(transcodePath);

  if (transcodeResultAlreadyExists) {
    return transcodePath;
  }

  // 鍙槸妫€鏌ヨ浆鐮佷骇鐗╂槸鍚﹀瓨鍦ㄧ殑璇濓紝鍒拌繖閲岃鏄庤浆鐮佹枃浠朵笉瀛樺湪锛岃繑鍥瀗ull琛ㄧず鏂囦欢涓嶅瓨鍦?  if (readOnly) {
    return null;
  }

  ensureDir(path.dirname(transcodeTempPath));


  // 杞爜鐘舵€佸垵濮嬪寲
  transcodeTaskStatus.set(transcodeTaskIdentifier, {
    percent: 0,
  });
  function onProgress(progressObj) {
    // 鏇存柊杞爜鐘舵€侊紝鐘舵€佹潵鑷猣luent-ffmpeg鐩存帴杈撳嚭鐨勮繘搴︿俊鎭紝鍖呭惈percent/timemark绛夊唴瀹?    transcodeTaskStatus.set(transcodeTaskIdentifier, progressObj);
  }
  await audioProcessor.convertAudioToM4a(fileFullPath, transcodeTempPath, targetBitRate, onProgress);
  transcodeTaskStatus.delete(transcodeTaskIdentifier);

  try {
    // 寮哄埗瑕嗙洊鐩爣鏂囦欢锛岀敱浜巜indows绯荤粺鍙兘浼氭湁鍐茬獊锛屽姞涓€涓猼ry catch淇濇姢
    fs.copyFileSync(transcodeTempPath, transcodePath);
  } catch(e) {
    console.log('trancode write file error: ', e);
  }

  fs.unlink(transcodeTempPath, (err) => {
    if (err) {
      console.error('delete temp transcode failed: ', err);
    }
  }); // 鍒犻櫎涓存椂鏂囦欢锛屼笉鐢ㄥ悓姝ョ瓑寰咃紝鑳藉垹鎺夊氨琛岋紝鏈夊彲鑳戒細鎶ラ敊锛屼笉鐢ㄥ鐞?
  setTimeout(() => {
    audioProcessor.deleteOldFiles(
      config.transcodeFolderDir,
      config.transcodeKeepCount
    );
  // }, 1000 * 60 * 8); // 寤舵椂鎵ц涓€娆＄紦瀛樻竻鐞?  }, 1000 * 10); // 寤舵椂鎵ц涓€娆＄紦瀛樻竻鐞?
  if (!fs.existsSync(transcodePath)) {
    throw new Error(`transcode final check error, output file not exist may due to some system error`);
  }

  return transcodePath;
}

// 璇锋眰涓€涓煶棰戝璞＄殑杞爜缁撴灉锛屽鏋滄病鏈夎В鐮侊紝鍒欑珛鍗宠В鐮侊紝瑙ｇ爜瀹屾垚鍚庡啀杩斿洖鏂囦欢娴?router.get('/transcode/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {
    if(!isValidRequest(req, res)) return;
    const workId = req.params.id;
    const hashIndex = req.params.index;
    const targetBitRate = parseSafeInt(req.query.bitRate, 128);

    const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

    // 鏈夋鍦ㄨ繘琛岀殑杞爜浠诲姟锛屽惊鐜瓑寰咃紝鐩村埌杞爜缁撴潫锛堟垚鍔?鎴栬€?澶辫触锛?    const loopWaitMs = 1000;
    let waitCount = 0;
    while (transcodeTaskStatus.has(transcodeTaskIdentifier)) {
      console.log('wait for same transcoding task...', ++waitCount);
      await asleep(loopWaitMs);
    }

    // 鍒拌繖閲岋紝鍙兘鍓嶄竴涓浆鐮佷换鍔″凡缁忔墽琛屽畬姣曪紝杩欓噷鍐嶆妫€鏌ヤ竴涓嬪搴旂殑杞爜浠诲姟鐘舵€侊紝
    // 鏈変竴涓ソ澶勶紝濡傛灉杞爜鎴愬姛锛岃繖閲屽皢鐩存帴sendFile
    //  濡傛灉杞爜澶辫触锛屾病鏈夎緭鍑洪渶瑕佺殑杞爜鏂囦欢璺緞锛屽垯杩欓噷浼氬啀涓€娆″皾璇曡浆鐮侊紝绛夊緟杞爜缁撴潫鍚庡啀sendFile锛屼綔涓轰竴閬撲繚闄?    try {
      const readOnly = false;
      const transcodePath = await doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate, readOnly);
      res.sendFile(transcodePath);
    } catch (err) {
      next(err);
    }
});

// 鑾峰彇瀵瑰簲闊抽鏂囦欢鐨勮浆鐮佹槸鍚﹀湪鏈湴鍙互鐩存帴浣跨敤
router.get('/pre-transcode/:id/:index',
  param('id').isInt(),
  param('index').isInt(),
  async (req, res, next) => {

  if(!isValidRequest(req, res)) return;
  const workId = req.params.id;
  const hashIndex = req.params.index;
  const targetBitRate = parseSafeInt(req.query.bitRate, 128);

  // 棣栧厛鐩存帴妫€鏌ユ槸鍚﹀凡鏈夎浆鐮佹枃浠跺彲浠ヤ娇鐢?  try {
    const readOnly = true;
    const transcodePath = await doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate, readOnly);
    if (transcodePath !== null) {
      res.send({ ready: Boolean(transcodePath), progress: null });
      return;
    }
  } catch (err) {
    // 鏂囦欢涓嶅瓨鍦紝璇存槑杞爜娌℃湁瀹屾垚锛屽悗缁彲浠ュ皾璇曞紑鍚浆鐮?  }

  // 妫€鏌ユ槸鍚︽湁姝ｅ湪杩涜涓殑杞爜浠诲姟锛屽苟杩斿洖瀵瑰簲鐨勮繘搴?  const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

  if (!transcodeTaskStatus.has(transcodeTaskIdentifier)) {
    // 娌℃湁瀵瑰簲鐨勮浆鐮佷换鍔?    res.send({ ready: false, progress: null });
    return;
  }

  // 鏈夎浆鐮佷换鍔★紝杩斿洖鍏惰繘搴?  progress = transcodeTaskStatus.get(transcodeTaskIdentifier);
  res.send({ ready: false, progress });
});

// 棰勮姹傦紝瀵逛竴涓煶棰戝璞¤繘琛岃浆鐮侊紝鏈嶅姟鍣ㄧ珛鍗宠繑鍥炴秷鎭紝杩欎釜璇锋眰鎸囩ず鐢ㄦ潵鎻愬墠璁╂湇鍔″櫒寮€濮嬭浆鐮侊紝
// 鏂逛究/transcode璇锋眰鍙互鐩存帴鍙栬浆鐮佺粨鏋滆€屼笉闇€瑕侀暱鏃堕棿绛夊緟锛?// 浣嗘槸娉ㄦ剰锛屽鏋減re-transcode瀹屾垚鍓嶏紝鏀跺埌浜嗗悓鍚嶇殑/transcode璇锋眰锛屽垯浼氬彂鐢熼澶栦竴娆¤浆鐮併€?router.post('/pre-transcode/:id/:index', 
  param('id').isInt(),
  param('index').isInt(),
  async (req, res) => {
    if(!isValidRequest(req, res)) return;
    const workId = req.params.id;
    const hashIndex = req.params.index;
    const targetBitRate = parseSafeInt(req.query.bitRate, 128);
    const transcodeTaskIdentifier = audioProcessor.genTranscodeTaskIdentifier(workId, hashIndex, targetBitRate);

    let isInTranscoding = transcodeTaskStatus.has(transcodeTaskIdentifier);
    res.send({
      message: 'pre-transcode started',
      alreadyTranscoding: isInTranscoding,
      progress: transcodeTaskStatus.get(transcodeTaskIdentifier) || null,
    });

    if (isInTranscoding) {
      // 宸叉湁杞爜浠诲姟锛岀洿鎺ラ€€鍑?      console.log("already transcoding, identifier: ", transcodeTaskIdentifier)
      return;
    }

    try {
      // 杞爜姝ｅ紡寮€濮嬶紝濡傛灉涔嬪墠宸茬粡杞爜瀹屾垚杩囷紝杩欎釜鍑芥暟浼氬緢蹇繑鍥?      await doTranscodeOrReadFromCache(workId, hashIndex, targetBitRate);
    } catch (err) {
      console.error('pre-transcode failed: ', err);
    }
});

// 璁＄畻闊抽鏂囦欢鐨勫搷搴oudnorm锛屽叾涓璴oudnorm.input_i鏄疞UFS锛屽鏋滄湁缂撳瓨锛屽垯鐩存帴鍙栫紦瀛樻暟鎹?router.get('/calculate/loudnorm/:id/:hash',
  param('id').isInt(),
  param('hash').isInt(),
  async (req, res, next) => {
    if (!isValidRequest(req, res)) return;
    const work_id = req.params.id;
    const hash = req.params.hash; // hash鍙互琛ㄧず姝岃瘝鏂囦欢鐨刪ash锛屼篃鍙互鏄痑i缈昏瘧姝岃瘝浠诲姟鐨刬d

    try {
      const work = await db.knex('t_work')
        .select('root_folder', 'dir', 'memo')
        .where('id', '=', work_id)
        .first();

      const rootFolder = config.rootFolders.find(rootFolder => rootFolder.name === work.root_folder);
      if (!rootFolder) {
        res.status(500).send({ error: `鎵句笉鍒版枃浠跺す: "${work.root_folder}"锛岃灏濊瘯閲嶅惎鏈嶅姟鍣ㄦ垨閲嶆柊鎵弿.` });
        return;
      }

      let fileName = "";
      const tracks = await getTrackList(work_id, path.join(rootFolder.path, work.dir), ensureIsJsonObject(work.memo))
      const track = tracks[hash];
      // 鏈湴杈撳叆鏂囦欢璺緞
      fileName = path.join(rootFolder.path, work.dir, track.subtitle || '', track.title);

      let audioInfo = {
        fileSize: 0, // not impl yet
      };

      // 鏈夎绠椾换鍔★紝绛夊緟璁＄畻瀹屾垚
      if (lufsCalculateTaskStatus.has(fileName)) {
        await lufsCalculateTaskStatus.get(fileName);
      }

      if (lufsPersistentCache.has(fileName)) {
        // 鑾峰彇缂撳瓨锛岀洿鎺ヨ繑鍥?        audioInfo = lufsPersistentCache.get(fileName);
      } else {
        console.log("start computing loudnorm for: ", fileName);
        const loudnormComputeTask = lightTaskQueue.add(async () => {
          return await audioProcessor.calculateLUFSSplit(fileName);
        });
        lufsCalculateTaskStatus.set(fileName, loudnormComputeTask);

        const loudnorm = await loudnormComputeTask;
        audioInfo.loudnorm = loudnorm;
        console.log("finished computing loudnorm for: ", fileName, loudnorm);
 
        lufsPersistentCache.set(fileName, audioInfo);
        lufsCalculateTaskStatus.delete(fileName); // 璁＄畻瀹屾垚锛屽叧闂绠椾换鍔¤褰曪紝浠ュ悗鍙互鐩存帴浠巆ache缂撳瓨璇诲彇

        // 鐢靛钩淇℃伅鍚庡彴鎸佺画璁＄畻锛屼笉瑕侀樆濉炰富绾跨▼锛屼娇鐢ㄤ换鍔￠槦鍒楅伩鍏嶅苟鍙戣繃澶?        void heavyTaskQueue.add(async () => {
          const peakLevels = await audioProcessor.getAudioPeaks(fileName)
          audioInfo.peakLevels = peakLevels;
          lufsPersistentCache.set(fileName, audioInfo);
          console.log("peakLevels compute finished for: ", fileName);
        });
      }

      res.send(audioInfo); 
    } catch(e) {
      next(e);
    }
  }
)

module.exports = router;
