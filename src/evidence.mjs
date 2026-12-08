// 已交证据的持久化：合成灰度图块原始字节 + 元数据（当时设备模式/boot/原因），
// 以及只追加的业务日志 journal.jsonl。所有写入都在本地 data 目录或临时目录。

import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, appendFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

let evidenceSeq = 0;
export function newEvidenceId() {
  evidenceSeq += 1;
  return `EV-${Date.now().toString(36).toUpperCase()}-${String(evidenceSeq).padStart(4, '0')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

let journalSeq = 0;

export function decodeGrayImage(imageField) {
  // 设备给的 image 是合成 8 位灰度图块的 base64（可能是裸字节，也可能带 data: 前缀）。
  let b64 = typeof imageField === 'string' ? imageField : '';
  const dataUrl = /^data:[^;]+;base64,(.+)$/s.exec(b64);
  if (dataUrl) b64 = dataUrl[1];
  const bytes = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
  if (!bytes.length) throw new Error('合成图块为空，不能作为取像证据');
  let min = 255;
  let max = 0;
  let sum = 0;
  for (const v of bytes) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  return {
    encoding: 'base64',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    gray: { min, max, mean: Number((sum / bytes.length).toFixed(3)) },
    rawBase64: b64,
  };
}

export class EvidenceStore {
  constructor(root) {
    this.root = root;
    this.evidenceDir = join(root, 'evidence');
    this.journalPath = join(root, 'journal.jsonl');
    this.records = new Map();
  }

  async init() {
    await mkdir(this.evidenceDir, { recursive: true });
    return this;
  }

  async appendJournal(entry) {
    journalSeq += 1;
    const record = {
      seq: journalSeq,
      wall: new Date().toISOString(),
      ...entry,
    };
    await appendFile(this.journalPath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  /** 保存一条取像证据：图块原件写 <id>.gray，元数据写 <id>.json。 */
  async saveEvidence(record) {
    const image = record.image;
    const imgPath = join(this.evidenceDir, `${record.id}.gray`);
    const metaPath = join(this.evidenceDir, `${record.id}.json`);
    if (image && image.rawBase64) {
      await writeFile(imgPath, Buffer.from(image.rawBase64, 'base64'));
      const { rawBase64, ...imageMeta } = image;
      record.image = { ...imageMeta, file: `${record.id}.gray` };
    }
    await writeFile(metaPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    this.records.set(record.id, record);
    await this.appendJournal({ type: 'evidence-saved', id: record.id, camera: record.camera, reason: record.reason });
    return record;
  }

  async saveJson(name, payload) {
    const path = join(this.root, name);
    await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return path;
  }

  async listEvidence() {
    if (this.records.size) return [...this.records.values()];
    const files = await readdir(this.evidenceDir).catch(() => []);
    const out = [];
    for (const f of files) {
      if (f.endsWith('.json')) {
        try {
          out.push(JSON.parse(await readFile(join(this.evidenceDir, f), 'utf8')));
        } catch {}
      }
    }
    return out.sort((a, b) => (a.savedAt ?? '').localeCompare(b.savedAt ?? ''));
  }

  /** 重新读回图块并核对哈希，证明保存的图未被改动。 */
  async verifyImage(record) {
    if (!record.image?.file) return { ok: false, reason: 'no-image-file' };
    const buf = await readFile(join(this.evidenceDir, record.image.file));
    const hash = createHash('sha256').update(buf).digest('hex');
    return { ok: hash === record.image.sha256, sha256: hash, expected: record.image.sha256, bytes: buf.length };
  }
}
