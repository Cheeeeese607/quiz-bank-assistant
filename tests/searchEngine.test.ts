import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SearchEngine } from '../src/core/searchEngine.js';
import { segmentDocument } from '../src/core/segmenter.js';
import type { QuestionChunk } from '../src/types/index.js';

describe('SearchEngine accuracy & speed', () => {
  it('matches across punctuation, fullwidth, blank placeholders, and question-number mismatches', () => {
    const samplePath = path.resolve(process.cwd(), 'examples', 'sample_quiz.txt');
    const text = fs.readFileSync(samplePath, 'utf8');
    const chunks = segmentDocument('doc1', 'sample_quiz.txt', [{ text, pageNumber: 1 }]);

    const engine = new SearchEngine();
    engine.loadChunks(chunks);

    // 1. Different question number & full-width parentheses + blanks
    const r1 = engine.search('99. 【单选题】中华人民共和国的根本政治制度是(____)');
    expect(r1.matches.length).toBeGreaterThan(0);
    expect(r1.matches[0].chunk.questionNumber).toBe('1');
    expect(r1.matches[0].chunk.answer).toBe('B');
    expect(r1.matches[0].score).toBeGreaterThanOrEqual(88);

    // 2. Full-width ASCII query
    const r2 = engine.search('ＨＴＴＰ协议工作在OSI参考模型的哪一层');
    expect(r2.matches[0].chunk.questionNumber).toBe('3');
    expect(r2.matches[0].chunk.answer).toBe('D');
    expect(r2.matches[0].matchLevel).toBe('exact');

    // 3. Highlight mapping points to exact text inside rawText
    const topMatch = r2.matches[0];
    expect(topMatch.highlights.length).toBeGreaterThan(0);
    const hlText = topMatch.chunk.rawText.slice(
      topMatch.highlights[0].start,
      topMatch.highlights[0].end
    );
    expect(hlText).toContain('HTTP');

    // 4. Minor typo resilience
    const r3 = engine.search('中国古代四大发明有造纸书、印刷术、火药');
    expect(r3.matches.length).toBeGreaterThan(0);
    expect(r3.matches[0].chunk.questionNumber).toBe('4');
    expect(r3.matches[0].chunk.answer).toBe('ABCD');
  });

  it('meets < 30ms query latency on a 5,000-question Chinese knowledge bank', () => {
    const topics = ['宪法', '民法典', '网络安全', '量子计算', '天文学', '地理科学', '算法结构', '操作系统', '数据库事务', '编译原理'];
    const actions = ['的核心特征是', '的基本原则包括', '在现代应用中的作用为', '首次提出于哪一时期', '对应的标准协议是'];
    const chunks: QuestionChunk[] = [];

    for (let i = 0; i < 5000; i++) {
      const topic = topics[i % topics.length];
      const action = actions[(i * 7) % actions.length];
      const uniqueTag = `编号${i + 10000}项`;
      const stem = `${i + 1}. 关于${topic}${action}（ ），以下关于${uniqueTag}的表述哪项正确？`;
      const rawText = `${stem}\nA. 选项甲${i}\nB. 选项乙${i}\nC. 选项丙${i}\nD. 选项丁${i}\n答案：C`;
      chunks.push({
        id: `bench#${i}`,
        docId: 'bench_doc',
        docName: '5000题库.txt',
        index: i,
        totalInDoc: 5000,
        questionNumber: String(i + 1),
        stem,
        options: [`A. 选项甲${i}`, `B. 选项乙${i}`, `C. 选项丙${i}`, `D. 选项丁${i}`],
        answer: 'C',
        rawText,
        startOffset: i * 100,
        endOffset: i * 100 + rawText.length
      });
    }

    const engine = new SearchEngine();
    engine.loadChunks(chunks);

    // Warm up JIT once
    engine.search('关于网络安全的基本原则包括，以下关于编号12345项的表述');

    const queries = [
      '88. 关于量子计算在现代应用中的作用为（ ），以下关于编号13573项的表述哪项正确',
      '关于天文学首次提出于哪一时期，以下关于编号14994项',
      '关于数据库事务的核心特征是，以下关于编号10408项',
      '关于编译原理对应的标准协议是，以下关于编号11899项'
    ];

    const latencies: number[] = [];
    for (const q of queries) {
      const res = engine.search(q, { maxResults: 5 });
      expect(res.matches.length).toBeGreaterThan(0);
      expect(res.matches[0].chunk.answer).toBe('C');
      latencies.push(res.elapsedMs);
    }

    const maxLatency = Math.max(...latencies);
    const avgLatency = latencies.reduce((a, b) => a + b, 0) / latencies.length;
    console.log(
      `5,000-question benchmark -> avg: ${avgLatency.toFixed(2)}ms, max: ${maxLatency.toFixed(2)}ms`
    );
    expect(maxLatency).toBeLessThan(30);
  });

  it('guarantees zero-miss exact sweep and cross-chunk boundary matching', () => {
    const chunks: QuestionChunk[] = [];
    // Populate > 350 chunks so Stage 1 inverted index path is active, with common overlapping bigrams
    for (let i = 0; i < 420; i++) {
      const stem =
        i === 418
          ? '关于中华人民共和国计算机信息系统安全保护条例中的独特罕见词元测试题'
          : `关于中华人民共和国计算机信息系统安全保护条例第${i}条常规题目`;
      chunks.push({
        id: `d#${i}`,
        docId: 'd',
        docName: 'd.txt',
        index: i,
        totalInDoc: 420,
        questionNumber: String(i + 1),
        stem,
        options: [],
        answer: i === 418 ? 'D' : 'A',
        rawText: `${i + 1}. ${stem}\n答案：${i === 418 ? 'D' : 'A'}`,
        startOffset: i * 100,
        endOffset: i * 100 + 50
      });
    }

    // Add adjacent boundary chunks where a sentence spans chunk 420 -> 421
    chunks.push({
      id: 'd#420',
      docId: 'd',
      docName: 'd.txt',
      index: 420,
      totalInDoc: 422,
      stem: '前半段结尾包含量子纠缠原理',
      options: [],
      rawText: '前半段结尾包含量子纠缠原理',
      startOffset: 42000,
      endOffset: 42020
    });
    chunks.push({
      id: 'd#421',
      docId: 'd',
      docName: 'd.txt',
      index: 421,
      totalInDoc: 422,
      stem: '与超导比特的协同调控机制',
      options: [],
      answer: '对',
      rawText: '与超导比特的协同调控机制\n答案：对',
      startOffset: 42021,
      endOffset: 42045
    });

    const engine = new SearchEngine();
    engine.loadChunks(chunks);

    const exactHit = engine.search('独特罕见词元测试题');
    expect(exactHit.matches.length).toBeGreaterThan(0);
    expect(exactHit.matches[0].chunk.answer).toBe('D');
    expect(exactHit.matches[0].matchLevel).toBe('exact');

    const boundaryHit = engine.search('量子纠缠原理与超导比特的协同');
    expect(boundaryHit.matches.length).toBeGreaterThan(0);
    expect(boundaryHit.matches[0].chunk.docId).toBe('d');
  });
});
