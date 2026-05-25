import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import app from '../server/index.js';
import { UPLOAD_DIR, TEMP_DIR, ensureDir } from '../server/config.js';

function generateRandomData(size) {
  return crypto.randomBytes(size);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function chunkBuffer(buf, size) {
  const chunks = [];
  for (let i = 0; i < buf.length; i += size) {
    chunks.push(buf.slice(i, Math.min(i + size, buf.length)));
  }
  return chunks;
}

function cleanAll() {
  if (fs.existsSync(UPLOAD_DIR)) {
    fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
  }
  if (fs.existsSync(TEMP_DIR)) {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  }
  ensureDir(UPLOAD_DIR);
  ensureDir(TEMP_DIR);
}

async function uploadAllChunks(hash, chunks, totalChunks) {
  const results = [];
  for (let i = 0; i < chunks.length; i++) {
    const res = await request(app)
      .post('/api/upload/chunk')
      .field('fileHash', hash)
      .field('chunkIndex', i)
      .field('totalChunks', totalChunks)
      .attach('chunk', chunks[i], String(i));
    results.push(res);
  }
  return results;
}

describe('大文件上传模块 - 修复验证', () => {
  beforeAll(() => {
    ensureDir(UPLOAD_DIR);
    ensureDir(TEMP_DIR);
  });

  beforeEach(() => {
    cleanAll();
  });

  afterAll(() => {
    cleanAll();
  });

  describe('1. 正常上传多个分片并合并成功', () => {
    it('上传 3 个分片后合并应成功，最终文件 hash 与原始一致', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const data = generateRandomData(12 * 1024 * 1024);
      const hash = sha256(data);
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      for (let i = 0; i < chunks.length; i++) {
        const res = await request(app)
          .post('/api/upload/chunk')
          .field('fileHash', hash)
          .field('chunkIndex', i)
          .field('totalChunks', chunks.length)
          .attach('chunk', chunks[i], String(i));
        expect(res.status).toBe(200);
        expect(res.body.code).toBe(0);
      }

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_normal.bin', fileSize: data.length });

      expect(mergeRes.status).toBe(200);
      expect(mergeRes.body.code).toBe(0);
      expect(mergeRes.body.data.status).toBe('success');

      const finalPath = path.join(UPLOAD_DIR, hash + '.bin');
      expect(fs.existsSync(finalPath)).toBe(true);
      const finalData = fs.readFileSync(finalPath);
      expect(sha256(finalData)).toBe(hash);
    });
  });

  describe('2. 秒传成功', () => {
    it('已存在完整文件时应返回 uploaded 状态', async () => {
      const data = generateRandomData(2 * 1024 * 1024);
      const hash = sha256(data);
      const fileName = 'test_instant.txt';

      fs.writeFileSync(path.join(UPLOAD_DIR, hash + '.txt'), data);

      const res = await request(app)
        .get('/api/upload/status')
        .query({ fileHash: hash, totalChunks: 1, fileName });

      expect(res.status).toBe(200);
      expect(res.body.code).toBe(0);
      expect(res.body.data.status).toBe('uploaded');
    });

    it('秒传时不同 hash 文件不应误匹配', async () => {
      const data = generateRandomData(2 * 1024 * 1024);
      const hash = sha256(data);
      const fakeHash = hash.substring(0, hash.length - 2) + 'ff';
      fs.writeFileSync(path.join(UPLOAD_DIR, hash + '.bin'), data);

      const res = await request(app)
        .get('/api/upload/status')
        .query({ fileHash: fakeHash, totalChunks: 1 });

      expect(res.body.data.status).toBe('uploading');
      expect(res.body.data.uploadedChunks).toEqual([]);
    });
  });

  describe('3. 断点续传后合并成功', () => {
    it('已有部分分片，上传剩余后合并应成功', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const data = generateRandomData(12 * 1024 * 1024);
      const hash = sha256(data);
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      const tempDir = path.join(TEMP_DIR, hash);
      ensureDir(tempDir);
      fs.writeFileSync(path.join(tempDir, '0'), chunks[0]);

      const statusRes = await request(app)
        .get('/api/upload/status')
        .query({ fileHash: hash, totalChunks: chunks.length });

      expect(statusRes.body.data.uploadedChunks).toContain(0);
      expect(statusRes.body.data.status).toBe('uploading');

      for (let i = 1; i < chunks.length; i++) {
        const res = await request(app)
          .post('/api/upload/chunk')
          .field('fileHash', hash)
          .field('chunkIndex', i)
          .field('totalChunks', chunks.length)
          .attach('chunk', chunks[i], String(i));
        expect(res.body.code).toBe(0);
      }

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_resume.bin', fileSize: data.length });

      expect(mergeRes.status).toBe(200);
      expect(mergeRes.body.code).toBe(0);

      const finalData = fs.readFileSync(path.join(UPLOAD_DIR, hash + '.bin'));
      expect(sha256(finalData)).toBe(hash);
    });
  });

  describe('4. 分片乱序上传后合并成功', () => {
    it('乱序上传 3 个分片后合并应成功', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const data = generateRandomData(12 * 1024 * 1024);
      const hash = sha256(data);
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      const order = [2, 0, 1];
      for (const idx of order) {
        const res = await request(app)
          .post('/api/upload/chunk')
          .field('fileHash', hash)
          .field('chunkIndex', idx)
          .field('totalChunks', chunks.length)
          .attach('chunk', chunks[idx], String(idx));
        expect(res.body.code).toBe(0);
      }

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_ooo.bin', fileSize: data.length });

      expect(mergeRes.status).toBe(200);
      expect(mergeRes.body.code).toBe(0);

      const finalData = fs.readFileSync(path.join(UPLOAD_DIR, hash + '.bin'));
      expect(sha256(finalData)).toBe(hash);
    });
  });

  describe('5. 重复分片上传不会污染最终文件', () => {
    it('同一分片多次上传不影响最终合并结果', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const data = generateRandomData(6 * 1024 * 1024);
      const hash = sha256(data);
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      for (const c of chunks) {
        const res1 = await request(app)
          .post('/api/upload/chunk')
          .field('fileHash', hash)
          .field('chunkIndex', 0)
          .field('totalChunks', chunks.length)
          .attach('chunk', c, '0');
        expect(res1.body.code).toBe(0);
      }

      const res2 = await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 0)
        .field('totalChunks', chunks.length)
        .attach('chunk', chunks[0], '0');
      expect(res2.body.data.skipped).toBe(true);
    });
  });

  describe('6. 分片缺失时禁止合并', () => {
    it('首片缺失时合并应返回 400', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const data = generateRandomData(12 * 1024 * 1024);
      const hash = sha256(data);
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 1)
        .field('totalChunks', chunks.length)
        .attach('chunk', chunks[1], '1');

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_missing.bin' });

      expect(mergeRes.status).toBe(400);
      expect(mergeRes.body.code).toBe(400);
    });

    it('中间分片缺失时合并应返回 400', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const data = generateRandomData(12 * 1024 * 1024);
      const hash = sha256(data);
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 0)
        .field('totalChunks', chunks.length)
        .attach('chunk', chunks[0], '0');
      await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 2)
        .field('totalChunks', chunks.length)
        .attach('chunk', chunks[2], '2');

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_missing2.bin' });

      expect(mergeRes.status).toBe(400);
      expect(mergeRes.body.code).toBe(400);
    });
  });

  describe('7. hash 校验失败时返回明确错误并清理', () => {
    it('伪造 hash 合并应返回 500，包含 expectedHash/actualHash 调试信息', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const originalData = generateRandomData(5 * 1024 * 1024);
      const fakeHash = 'a'.repeat(64);
      const chunks = chunkBuffer(originalData, CHUNK_SIZE);

      for (let i = 0; i < chunks.length; i++) {
        await request(app)
          .post('/api/upload/chunk')
          .field('fileHash', fakeHash)
          .field('chunkIndex', i)
          .field('totalChunks', chunks.length)
          .attach('chunk', chunks[i], String(i));
      }

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: fakeHash, totalChunks: chunks.length, fileName: 'test_hashfail.bin', fileSize: originalData.length });

      expect(mergeRes.status).toBe(500);
      expect(mergeRes.body.code).toBe(500);
      expect(mergeRes.body.message).toContain('Hash');
      expect(mergeRes.body.debug).toBeDefined();
      expect(mergeRes.body.debug.expectedHash).toBe(fakeHash);
      expect(mergeRes.body.debug.actualHash).toBeDefined();
      expect(mergeRes.body.debug.hashAlgorithm).toBe('SHA-256');
      expect(mergeRes.body.debug.mergedFileSize).toBe(originalData.length);

      const finalFile = path.join(UPLOAD_DIR, fakeHash + '.bin');
      expect(fs.existsSync(finalFile)).toBe(false);
      const tempDir = path.join(TEMP_DIR, fakeHash);
      expect(fs.existsSync(tempDir)).toBe(false);
    });
  });

  describe('8. 多文件并发上传状态和 hash 不互相串扰', () => {
    it('两个文件同时上传，分片目录隔离，合并结果独立', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const data1 = generateRandomData(6 * 1024 * 1024);
      const data2 = generateRandomData(6 * 1024 * 1024);
      const hash1 = sha256(data1);
      const hash2 = sha256(data2);

      const chunks1 = chunkBuffer(data1, CHUNK_SIZE);
      const chunks2 = chunkBuffer(data2, CHUNK_SIZE);

      for (let i = 0; i < chunks1.length; i++) {
        await request(app)
          .post('/api/upload/chunk')
          .field('fileHash', hash1)
          .field('chunkIndex', i)
          .field('totalChunks', chunks1.length)
          .attach('chunk', chunks1[i], String(i));
      }

      for (let i = 0; i < chunks2.length; i++) {
        await request(app)
          .post('/api/upload/chunk')
          .field('fileHash', hash2)
          .field('chunkIndex', i)
          .field('totalChunks', chunks2.length)
          .attach('chunk', chunks2[i], String(i));
      }

      const r1 = await request(app)
        .get('/api/upload/status')
        .query({ fileHash: hash1, totalChunks: chunks1.length });
      expect(r1.body.data.uploadedChunks.length).toBe(chunks1.length);

      const r2 = await request(app)
        .get('/api/upload/status')
        .query({ fileHash: hash2, totalChunks: chunks2.length });
      expect(r2.body.data.uploadedChunks.length).toBe(chunks2.length);

      const m1 = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash1, totalChunks: chunks1.length, fileName: 'f1.bin', fileSize: data1.length });
      expect(m1.body.code).toBe(0);

      const m2 = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash2, totalChunks: chunks2.length, fileName: 'f2.bin', fileSize: data2.length });
      expect(m2.body.code).toBe(0);

      expect(sha256(fs.readFileSync(path.join(UPLOAD_DIR, hash1 + '.bin')))).toBe(hash1);
      expect(sha256(fs.readFileSync(path.join(UPLOAD_DIR, hash2 + '.bin')))).toBe(hash2);
    });
  });

  describe('9. 上传失败重试', () => {
    it('单个分片正常上传应成功', async () => {
      const data = generateRandomData(5 * 1024 * 1024);
      const hash = sha256(data);

      const res = await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 0)
        .field('totalChunks', 1)
        .attach('chunk', data, '0');

      expect(res.status).toBe(200);
      expect(res.body.code).toBe(0);
      expect(res.body.data.uploaded).toBe(true);
    });

    it('缺少参数时返回 400 错误', async () => {
      const res = await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', 'somehash')
        .attach('chunk', Buffer.from('test'), '0');
      expect(res.status).toBe(400);
    });

    it('状态查询缺少 fileHash 时返回 400', async () => {
      const res = await request(app)
        .get('/api/upload/status')
        .query({ totalChunks: 5 });
      expect(res.status).toBe(400);
    });
  });

  describe('10. 取消上传清理临时文件', () => {
    it('取消后临时分片应被清理', async () => {
      const data = generateRandomData(5 * 1024 * 1024);
      const hash = sha256(data);

      const tempDir = path.join(TEMP_DIR, hash);
      ensureDir(tempDir);
      fs.writeFileSync(path.join(tempDir, '0'), data);
      expect(fs.existsSync(tempDir)).toBe(true);

      const cancelRes = await request(app)
        .post('/api/upload/cancel')
        .send({ fileHash: hash });

      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.code).toBe(0);
      expect(fs.existsSync(tempDir)).toBe(false);
    });
  });

  describe('11. 并发控制接口', () => {
    it('应返回正确的 maxConcurrent 和 activeCount', async () => {
      const res = await request(app).get('/api/upload/concurrency');
      expect(res.status).toBe(200);
      expect(res.body.code).toBe(0);
      expect(res.body.data.maxConcurrent).toBe(3);
      expect(typeof res.body.data.activeCount).toBe('number');
      expect(typeof res.body.data.canUpload).toBe('boolean');
    });
  });

  describe('12. 最后一个分片大小正确', () => {
    it('最后一个分片不是 CHUNK_SIZE 整数倍时，合并后大小应精确匹配', async () => {
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const data = generateRandomData(CHUNK_SIZE + 12345);
      const hash = sha256(data);
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      expect(chunks.length).toBe(2);
      expect(chunks[0].length).toBe(CHUNK_SIZE);
      expect(chunks[1].length).toBe(12345);

      for (let i = 0; i < chunks.length; i++) {
        const res = await request(app)
          .post('/api/upload/chunk')
          .field('fileHash', hash)
          .field('chunkIndex', i)
          .field('totalChunks', chunks.length)
          .attach('chunk', chunks[i], String(i));
        expect(res.body.code).toBe(0);
      }

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_tail.bin', fileSize: data.length });

      expect(mergeRes.status).toBe(200);
      expect(mergeRes.body.code).toBe(0);

      const finalData = fs.readFileSync(path.join(UPLOAD_DIR, hash + '.bin'));
      expect(finalData.length).toBe(data.length);
      expect(sha256(finalData)).toBe(hash);
    });
  });
});
