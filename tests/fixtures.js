// 시험용 폴더를 만든다: 텍스트(UTF-8·CP949), docx, xlsx, pdf, 인증 정보 파일
import fs from 'node:fs/promises';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';

const zip = (files) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));

const docx = zip({
  'word/document.xml': `<w:document><w:body>
<w:p><w:r><w:t>출장비 지급 규정</w:t></w:r></w:p>
<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">국내 출장의 숙박비는 1박 </w:t></w:r><w:r><w:t>12만 원까지 지급한다.</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>직급</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>일비</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>사원 &amp; 대리</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>30,000</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>`,
});

const xlsx = zip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="출장내역" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/styles.xml': '<styleSheet><cellXfs count="2"><xf numFmtId="0" fontId="0"/><xf numFmtId="14" fontId="0"/></cellXfs></styleSheet>',
  'xl/sharedStrings.xml': '<sst><si><t>날짜</t></si><si><r><t>금</t></r><r><t>액</t></r></si><si><t>부산</t></si></sst>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" s="1"><v>46023</v></c><c r="B2" t="s"><v>2</v></c><c r="C2"><v>120000</v></c></row></sheetData></worksheet>`,
});

function pdf(pages) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  pages.forEach((t, i) => {
    const s = t ? `BT /F1 12 Tf 72 720 Td (${t}) Tj ET` : '';
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

export async function makeFixtures(dir) {
  const put = async (name, data) => {
    const p = path.join(dir, name);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, data);
  };
  await put('규정/출장비 규정.docx', docx);
  await put('규정/출장 내역.xlsx', xlsx);
  await put('규정/travel-policy.pdf', pdf(['Travel policy', 'Lodging limit is 120 USD']));
  await put('규정/scan.pdf', pdf(['']));
  await put('회의록.txt', '12월 회의록\n다음 출장은 부산으로 간다.\n숙박 예약은 총무팀이 한다.\n');
  // "출장 메모" 를 CP949 로 저장한 것
  await put('옛메모.txt', Buffer.from([0xc3, 0xe2, 0xc0, 0xe5, 0x20, 0xb8, 0xde, 0xb8, 0xf0]));
  await put('.env', 'API_KEY=출장-비밀');
  await put('server.pem', '출장 PRIVATE');
  await put('긴문서.md', '가나다라마바사아자차'.repeat(3000));
}
