const path = require('path');
const crypto = require('crypto');

const UPLOAD_DIR = path.resolve(__dirname, '..', 'uploads');
const TEMP_DIR = path.resolve(__dirname, '..', 'temp');

const CHUNK_SIZE = 5 * 1024 * 1024;
const MAX_CONCURRENT_FILES = 3;
const MAX_RETRY_TIMES = 3;

const uploaders = new Map();

function ensureDir(dir) {
  const fs = require('fs');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function computeFileHash(filePath) {
  return new Promise((resolve, reject) => {
    const fs = require('fs');
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function computeBufferHash(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

function getTempDir(fileHash) {
  return path.join(TEMP_DIR, fileHash);
}

function getChunkPath(fileHash, chunkIndex) {
  return path.join(getTempDir(fileHash), String(chunkIndex));
}

function getFinalPath(fileHash, fileName) {
  const ext = path.extname(fileName || '');
  return path.join(UPLOAD_DIR, `${fileHash}${ext}`);
}

function getMergedPath(fileHash) {
  return path.join(UPLOAD_DIR, fileHash);
}

ensureDir(UPLOAD_DIR);
ensureDir(TEMP_DIR);

module.exports = {
  UPLOAD_DIR,
  TEMP_DIR,
  CHUNK_SIZE,
  MAX_CONCURRENT_FILES,
  MAX_RETRY_TIMES,
  uploaders,
  ensureDir,
  computeFileHash,
  computeBufferHash,
  getTempDir,
  getChunkPath,
  getFinalPath,
  getMergedPath,
};
