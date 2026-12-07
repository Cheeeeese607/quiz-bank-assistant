import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { segmentDocument } from '../src/core/segmenter.js';

describe('segmenter', () => {
  it('segments sample_quiz.txt and links trailing answer key accurately', () => {
    const samplePath = path.resolve(process.cwd(), 'examples', 'sample_quiz.txt');
    const text = fs.readFileSync(samplePath, 'utf8');
    const chunks = segmentDocument('doc_sample', 'sample_quiz.txt', [{ text, pageNumber: 1 }]);

    expect(chunks.length).toBe(15);

    expect(chunks[0].questionNumber).toBe('1');
    expect(chunks[0].questionType).toBe('单选题');
    expect(chunks[0].options.length).toBe(4);
    expect(chunks[0].answer).toBe('B');
    expect(chunks[0].analysis).toContain('人民代表大会制度');

    // Inline bracket answer extraction (Question 9)
    expect(chunks[8].questionNumber).toBe('9');
    expect(chunks[8].answer).toBe('B');

    // Linked from trailing 参考答案 section (Questions 11..15)
    expect(chunks[10].questionNumber).toBe('11');
    expect(chunks[10].answer).toBe('C');
    expect(chunks[12].questionNumber).toBe('13');
    expect(chunks[12].answer).toBe('ABD');
    expect(chunks[13].questionNumber).toBe('14');
    expect(chunks[13].answer).toBe('正确');
    expect(chunks[14].questionNumber).toBe('15');
    expect(chunks[14].answer).toBe('7');
  });

  it('does not falsely split on years or decimal numbers inside stem/analysis', () => {
    const text = `
1. 2024年3月召开的重要会议中，GDP增长目标约为 5.0% 左右。
A. 正确
B. 错误
答案：A
解析：2024. 5月数据也表明趋势稳定。1. 第一点原因；2. 第二点原因。

2. 下列哪项属于计算机输出设备？
A. 键盘
B. 显示器
答案：B
`;
    const chunks = segmentDocument('doc_guard', 'guard.txt', [{ text, pageNumber: 1 }]);
    expect(chunks.length).toBe(2);
    expect(chunks[0].questionNumber).toBe('1');
    expect(chunks[0].analysis).toContain('第二点原因');
    expect(chunks[1].questionNumber).toBe('2');
  });

  it('falls back to overlapping chunks on unstructured prose documents', () => {
    const para1 = '第一段：人工智能是研究、开发用于模拟、延伸和扩展人的智能的理论、方法、技术及应用系统的一门新的技术科学。'.repeat(5);
    const para2 = '第二段：机器学习作为人工智能的核心分支，通过数据驱动模型自动改进性能。'.repeat(5);
    const chunks = segmentDocument('doc_prose', 'notes.txt', [
      { text: `${para1}\n\n${para2}`, pageNumber: 1 }
    ]);

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0].pageNumber).toBe(1);
    expect(chunks[0].rawText.length).toBeGreaterThan(100);
  });

  it('preserves text before the first numbered question with zero loss', () => {
    const text = `
本文件为竞赛导读说明：开篇重要提示与前置知识点（宪法第一条核心内容）。

1. 第一道正式编号题目？
答案：A

2. 第二道正式编号题目？
答案：B
`;
    const chunks = segmentDocument('doc_lead', 'lead.txt', [{ text, pageNumber: 1 }]);
    expect(chunks.length).toBe(3);
    expect(chunks[0].rawText).toContain('开篇重要提示与前置知识点');
    expect(chunks[1].questionNumber).toBe('1');
    expect(chunks[2].questionNumber).toBe('2');
  });

  it('does not truncate later question sections when an intermediate 参考答案 block appears', () => {
    const text = `
一、单选题
1. 第一部分第一题？
A. 错  B. 对
2. 第一部分第二题？
A. 对  B. 错

参考答案：
1. B  2. A

二、多选题
3. 第二部分第三题（答案不应被截断）？
A. 甲
B. 乙
C. 丙
答案：AB

4. 第二部分第四题？
A. 丁
B. 戊
答案：B
`;
    const chunks = segmentDocument('doc_multi', 'multi.txt', [{ text, pageNumber: 1 }]);
    expect(chunks.length).toBe(4);
    expect(chunks[0].answer).toBe('B');
    expect(chunks[1].answer).toBe('A');
    expect(chunks[2].questionNumber).toBe('3');
    expect(chunks[2].answer).toBe('AB');
    expect(chunks[3].questionNumber).toBe('4');
    expect(chunks[3].answer).toBe('B');
  });

  it('recognizes space-separated, bracketed, circled, and unnumbered Q&A formats', () => {
    const text = `
1 我国最高国家权力机关是全国人民代表大会吗？
答案：是

[2] 计算机 CPU 由运算器和控制器组成？
答案：正确

① 太阳系最大的行星是木星？
答案：对

3：下列哪项属于操作系统？
A. Linux
B. Python
答案：A
`;
    const chunks = segmentDocument('doc_formats', 'formats.txt', [{ text, pageNumber: 1 }]);
    expect(chunks.length).toBe(4);
    expect(chunks.map((c) => c.questionNumber)).toEqual(['1', '2', '1', '3']);
    expect(chunks.map((c) => c.answer)).toEqual(['是', '正确', '对', 'A']);

    const unnumberedText = `
世界上最长的河流是哪一条？
A. 长江
B. 尼罗河
答案：B

我国的首都是哪里？
答案：北京
`;
    const unChunks = segmentDocument('doc_un', 'un.txt', [{ text: unnumberedText, pageNumber: 1 }]);
    expect(unChunks.length).toBe(2);
    expect(unChunks[0].answer).toBe('B');
    expect(unChunks[1].answer).toBe('北京');
  });

  it('splits unnumbered questions glued after a numbered question and sub-splits giant chunks', () => {
    const glued = `
1. 第一题有编号？
答案：A

这是一道没有编号但是紧跟在后面的题目？
A. 选项一
B. 选项二
答案：B
`;
    const gluedChunks = segmentDocument('doc_glue', 'glue.txt', [{ text: glued, pageNumber: 1 }]);
    expect(gluedChunks.length).toBe(2);
    expect(gluedChunks[0].questionNumber).toBe('1');
    expect(gluedChunks[1].stem).toContain('没有编号');
    expect(gluedChunks[1].answer).toBe('B');

    const giantPara = '1. 超长文本起始内容。\n' + '这是包含大量无编号说明与隐藏知识点的段落文字内容。'.repeat(60) + '\n2. 末尾编号题？\n答案：C';
    const giantChunks = segmentDocument('doc_giant', 'giant.txt', [{ text: giantPara, pageNumber: 1 }]);
    expect(giantChunks.length).toBeGreaterThan(2);
    expect(giantChunks.every((c) => c.rawText.length <= 1400)).toBe(true);
  });
});
