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

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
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

describe('大文件上传模块 - 集成测试', () => {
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

  describe('1. 秒传', () => {
    it('当文件已存在于服务端时，应返回秒传成功', async () => {
      const data = generateRandomData(2 * 1024 * 1024);
      const hash = md5(data);
      const fileName = 'test_instant.txt';

      fs.writeFileSync(path.join(UPLOAD_DIR, hash + path.extname(fileName)), data);

      const res = await request(app)
        .get('/api/upload/status')
        .query({ fileHash: hash, totalChunks: 1, fileName });

      expect(res.status).toBe(200);
      expect(res.body.code).toBe(0);
      expect(res.body.data.status).toBe('uploaded');
    });

    it('文件不存在时应返回 uploading 状态', async () => {
      const res = await request(app)
        .get('/api/upload/status')
        .query({ fileHash: 'nonexistent_hash_12345', totalChunks: 5 });

      expect(res.status).toBe(200);
      expect(res.body.code).toBe(0);
      expect(res.body.data.status).toBe('uploading');
      expect(res.body.data.uploadedChunks).toEqual([]);
    });
  });

  describe('2. 断点续传', () => {
    it('应能查询已上传的分片并继续上传', async () => {
      const data = generateRandomData(6 * 1024 * 1024);
      const hash = md5(data);
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      const tempDir = path.join(TEMP_DIR, hash);
      ensureDir(tempDir);
      fs.writeFileSync(path.join(tempDir, '0'), chunks[0]);

      const statusRes = await request(app)
        .get('/api/upload/status')
        .query({ fileHash: hash, totalChunks: chunks.length });

      expect(statusRes.body.data.uploadedChunks).toContain(0);
      expect(statusRes.body.data.status).toBe('uploading');
    });

    it('上传剩余分片后应能合并成功', async () => {
      const data = generateRandomData(6 * 1024 * 1024);
      const hash = md5(data);
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      const tempDir = path.join(TEMP_DIR, hash);
      ensureDir(tempDir);
      fs.writeFileSync(path.join(tempDir, '0'), chunks[0]);

      const res = await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 1)
        .field('totalChunks', chunks.length)
        .attach('chunk', chunks[1], '1');

      expect(res.status).toBe(200);
      expect(res.body.code).toBe(0);

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_resume.bin' });

      expect(mergeRes.status).toBe(200);
      expect(mergeRes.body.code).toBe(0);
      expect(mergeRes.body.data.status).toBe('success');
    });
  });

  describe('3. 分片乱序上传', () => {
    it('乱序上传分片后应能正确合并', async () => {
      const data = generateRandomData(12 * 1024 * 1024);
      const hash = md5(data);
      const CHUNK_SIZE = 5 * 1024 * 1024;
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
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_ooo.bin' });

      expect(mergeRes.status).toBe(200);
      expect(mergeRes.body.code).toBe(0);

      const finalPath = path.join(UPLOAD_DIR, hash + '.bin');
      expect(fs.existsSync(finalPath)).toBe(true);
      const finalData = fs.readFileSync(finalPath);
      expect(md5(finalData)).toBe(hash);
    });
  });

  describe('4. 重复分片上传', () => {
    it('重复上传同一分片应被跳过且不报错', async () => {
      const data = generateRandomData(5 * 1024 * 1024);
      const hash = md5(data);
      const chunk = data;

      const res1 = await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 0)
        .field('totalChunks', 1)
        .attach('chunk', chunk, '0');

      expect(res1.body.code).toBe(0);
      expect(res1.body.data.skipped).toBe(false);

      const res2 = await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 0)
        .field('totalChunks', 1)
        .attach('chunk', chunk, '0');

      expect(res2.body.code).toBe(0);
      expect(res2.body.data.skipped).toBe(true);
    });
  });

  describe('5. 分片缺失时禁止合并', () => {
    it('分片缺失时合并应返回错误', async () => {
      const data = generateRandomData(12 * 1024 * 1024);
      const hash = md5(data);
      const CHUNK_SIZE = 5 * 1024 * 1024;
      const chunks = chunkBuffer(data, CHUNK_SIZE);

      await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', hash)
        .field('chunkIndex', 0)
        .field('totalChunks', chunks.length)
        .attach('chunk', chunks[0], '0');

      const mergeRes = await request(app)
        .post('/api/upload/merge')
        .send({ fileHash: hash, totalChunks: chunks.length, fileName: 'test_missing.bin' });

      expect(mergeRes.status).toBe(400);
      expect(mergeRes.body.code).toBe(400);
      expect(mergeRes.body.message).toContain('不完整');
    });

    it('中间分片缺失时合并应返回错误', async () => {
      const data = generateRandomData(12 * 1024 * 1024);
      const hash = md5(data);
      const CHUNK_SIZE = 5 * 1024 * 1024;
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

  describe('6. 取消上传清理临时文件', () => {
    it('取消上传后应清理临时分片', async () => {
      const data = generateRandomData(5 * 1024 * 1024);
      const hash = md5(data);

      const tempDir = path.join(TEMP_DIR, hash);
      ensureDir(tempDir);
      fs.writeFileSync(path.join(tempDir, '0'), data);

      expect(fs.existsSync(tempDir)).toBe(true);

      const cancelRes = await request(app)
        .post('/api/upload/cancel')
        .send({ fileHash: hash });

      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.code).toBe(0);
      expect(cancelRes.body.data.canceled).toBe(true);

      expect(fs.existsSync(tempDir)).toBe(false);
    });
  });

  describe('7. hash 校验失败', () => {
    it('合并后 hash 不一致时应返回错误并清理文件', async () => {
      const originalData = generateRandomData(5 * 1024 * 1024);
      const fakeHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const CHUNK_SIZE = 5 * 1024 * 1024;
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
        .send({ fileHash: fakeHash, totalChunks: chunks.length, fileName: 'test_hashfail.bin' });

      expect(mergeRes.status).toBe(500);
      expect(mergeRes.body.code).toBe(500);
      expect(mergeRes.body.message).toContain('Hash');

      const finalFile = path.join(UPLOAD_DIR, fakeHash + '.bin');
      expect(fs.existsSync(finalFile)).toBe(false);

      const tempDir = path.join(TEMP_DIR, fakeHash);
      expect(fs.existsSync(tempDir)).toBe(false);
    });
  });

  describe('8. 上传失败重试', () => {
    it('单个分片上传应正常成功', async () => {
      const data = generateRandomData(5 * 1024 * 1024);
      const hash = md5(data);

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

    it('缺少参数时应返回 400 错误', async () => {
      const res = await request(app)
        .post('/api/upload/chunk')
        .field('fileHash', 'somehash')
        .attach('chunk', Buffer.from('test'), '0');

      expect(res.status).toBe(400);
    });

    it('状态查询缺少 fileHash 时应返回 400', async () => {
      const res = await request(app)
        .get('/api/upload/status')
        .query({ totalChunks: 5 });

      expect(res.status).toBe(400);
    });
  });

  describe('并发控制', () => {
    it('查询并发状态应返回正确结果', async () => {
      const res = await request(app).get('/api/upload/concurrency');

      expect(res.status).toBe(200);
      expect(res.body.code).toBe(0);
      expect(res.body.data.maxConcurrent).toBe(3);
      expect(typeof res.body.data.activeCount).toBe('number');
      expect(typeof res.body.data.canUpload).toBe('boolean');
    });
  });
});
