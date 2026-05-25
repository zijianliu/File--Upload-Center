const fs = require('fs');
const path = require('path');
const { UPLOAD_DIR, TEMP_DIR, ensureDir, getTempDir, getChunkPath, getFinalPath } = require('../config');

function getUploadedChunks(fileHash) {
  const chunkDir = getTempDir(fileHash);
  if (!fs.existsSync(chunkDir)) return [];
  const files = fs.readdirSync(chunkDir);
  return files.map(Number).filter(n => !isNaN(n)).sort((a, b) => a - b);
}

function saveChunk(fileHash, chunkIndex, buffer) {
  const chunkDir = getTempDir(fileHash);
  ensureDir(chunkDir);
  const chunkPath = getChunkPath(fileHash, chunkIndex);
  fs.writeFileSync(chunkPath, buffer);
  return true;
}

function hasChunk(fileHash, chunkIndex) {
  return fs.existsSync(getChunkPath(fileHash, chunkIndex));
}

function isComplete(fileHash, totalChunks) {
  const uploaded = getUploadedChunks(fileHash);
  if (uploaded.length !== totalChunks) return false;
  for (let i = 0; i < totalChunks; i++) {
    if (!uploaded.includes(i)) return false;
  }
  return true;
}

function mergeChunks(fileHash, totalChunks, finalFileName) {
  return new Promise((resolve, reject) => {
    const chunkDir = getTempDir(fileHash);
    if (!fs.existsSync(chunkDir)) {
      return reject(new Error('临时分片目录不存在'));
    }

    const uploadedChunks = getUploadedChunks(fileHash);

    if (uploadedChunks.length !== totalChunks) {
      return reject(new Error(`分片不完整：需要 ${totalChunks}，实际 ${uploadedChunks.length}`));
    }

    for (let i = 0; i < totalChunks; i++) {
      if (!uploadedChunks.includes(i)) {
        return reject(new Error(`缺失分片：${i}`));
      }
    }

    ensureDir(UPLOAD_DIR);
    const finalPath = getFinalPath(fileHash, finalFileName);
    const writeStream = fs.createWriteStream(finalPath);

    let index = 0;

    function writeNext() {
      if (index >= totalChunks) {
        writeStream.end();
        return;
      }
      const chunkPath = getChunkPath(fileHash, index);
      const readStream = fs.createReadStream(chunkPath);
      readStream.pipe(writeStream, { end: false });
      readStream.on('end', () => {
        index++;
        writeNext();
      });
      readStream.on('error', (err) => {
        writeStream.end();
        reject(err);
      });
    }

    writeStream.on('finish', () => {
      resolve(finalPath);
    });

    writeStream.on('error', (err) => {
      reject(err);
    });

    writeNext();
  });
}

function cleanupChunks(fileHash) {
  const chunkDir = getTempDir(fileHash);
  if (fs.existsSync(chunkDir)) {
    const rimraf = require('fs');
    rimraf.rmSync(chunkDir, { recursive: true, force: true });
  }
}

function cleanupFinalFile(fileHash) {
  const dir = UPLOAD_DIR;
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir);
  files.forEach((f) => {
    if (f.startsWith(fileHash)) {
      fs.rmSync(path.join(dir, f), { force: true });
    }
  });
}

function hasCompleteFile(fileHash) {
  const dir = UPLOAD_DIR;
  if (!fs.existsSync(dir)) return false;
  const files = fs.readdirSync(dir);
  return files.some((f) => {
    const nameNoExt = f.replace(/\.[^/.]+$/, '');
    return nameNoExt === fileHash;
  });
}

module.exports = {
  getUploadedChunks,
  saveChunk,
  hasChunk,
  isComplete,
  mergeChunks,
  cleanupChunks,
  cleanupFinalFile,
  hasCompleteFile,
};
