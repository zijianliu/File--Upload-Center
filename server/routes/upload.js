const express = require('express');
const multer = require('multer');
const fs = require('fs');
const router = express.Router();
const {
  uploaders,
  MAX_CONCURRENT_FILES,
  getFinalPath,
} = require('../config');
const {
  getUploadedChunks,
  saveChunk,
  hasChunk,
  isComplete,
  mergeChunks,
  cleanupChunks,
  cleanupFinalFile,
  hasCompleteFile,
} = require('../utils/storage');
const { computeFileHash } = require('../utils/hash');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

router.get('/status', async (req, res) => {
  const { fileHash, totalChunks, fileName } = req.query;

  if (!fileHash) {
    return res.status(400).json({ code: 400, message: '缺少 fileHash' });
  }

  if (hasCompleteFile(fileHash)) {
    return res.json({
      code: 0,
      data: {
        status: 'uploaded',
        uploadedChunks: [],
        url: `/uploads/${fileHash}`,
      },
    });
  }

  const uploaded = getUploadedChunks(fileHash);

  if (totalChunks && uploaded.length === parseInt(totalChunks) && isComplete(fileHash, parseInt(totalChunks))) {
    return res.json({
      code: 0,
      data: {
        status: 'uploaded',
        uploadedChunks: uploaded,
        url: `/uploads/${fileHash}`,
      },
    });
  }

  return res.json({
    code: 0,
    data: {
      status: 'uploading',
      uploadedChunks: uploaded,
    },
  });
});

router.post('/chunk', upload.single('chunk'), async (req, res) => {
  const { fileHash, chunkIndex, totalChunks } = req.body;

  if (!fileHash || chunkIndex === undefined) {
    return res.status(400).json({ code: 400, message: '参数不完整' });
  }

  const chunkIdx = parseInt(chunkIndex);

  if (hasChunk(fileHash, chunkIdx)) {
    return res.json({ code: 0, data: { uploaded: true, skipped: true } });
  }

  if (!req.file) {
    return res.status(400).json({ code: 400, message: '缺少分片文件' });
  }

  try {
    saveChunk(fileHash, chunkIdx, req.file.buffer);
    return res.json({ code: 0, data: { uploaded: true, skipped: false } });
  } catch (err) {
    return res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/merge', async (req, res) => {
  const { fileHash, totalChunks, fileName, fileSize } = req.body;

  if (!fileHash || totalChunks === undefined) {
    return res.status(400).json({ code: 400, message: '参数不完整' });
  }

  const total = parseInt(totalChunks);

  if (!isComplete(fileHash, total)) {
    return res.status(400).json({
      code: 400,
      message: '分片不完整，无法合并',
    });
  }

  try {
    const finalPath = await mergeChunks(fileHash, total, fileName);

    const serverHash = await computeFileHash(finalPath);
    const mergedStats = fs.statSync(finalPath);
    if (serverHash !== fileHash) {
      cleanupFinalFile(fileHash);
      cleanupChunks(fileHash);
      return res.status(500).json({
        code: 500,
        message: 'Hash 校验失败，文件可能已损坏',
        debug: {
          expectedHash: fileHash,
          actualHash: serverHash,
          hashAlgorithm: 'SHA-256',
          mergedFileSize: mergedStats.size,
          expectedFileSize: fileSize ? parseInt(fileSize) : null,
        },
      });
    }

    cleanupChunks(fileHash);

    return res.json({
      code: 0,
      data: {
        status: 'success',
        url: `/uploads/${fileHash}`,
        filePath: finalPath,
      },
    });
  } catch (err) {
    cleanupChunks(fileHash);
    cleanupFinalFile(fileHash);
    return res.status(500).json({ code: 500, message: err.message });
  }
});

router.post('/cancel', async (req, res) => {
  const { fileHash } = req.body;

  if (!fileHash) {
    return res.status(400).json({ code: 400, message: '缺少 fileHash' });
  }

  try {
    cleanupChunks(fileHash);
    return res.json({ code: 0, data: { canceled: true } });
  } catch (err) {
    return res.status(500).json({ code: 500, message: err.message });
  }
});

router.get('/concurrency', (req, res) => {
  const activeCount = Array.from(uploaders.values()).filter(
    (u) => u.status === 'uploading'
  ).length;
  return res.json({
    code: 0,
    data: {
      activeCount,
      maxConcurrent: MAX_CONCURRENT_FILES,
      canUpload: activeCount < MAX_CONCURRENT_FILES,
    },
  });
});

module.exports = router;
