const crypto = require('crypto');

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

module.exports = {
  computeFileHash,
  computeBufferHash,
};
