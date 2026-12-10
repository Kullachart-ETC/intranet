// ตารางประชุมและวันหยุดบริษัท (HO & Factory) — ถอดจาก "Calendar Meeting 2026 HO&Fac 2026.pdf" และ "Calendar Meeting 2027 HO&Fac.pdf"
// สัญลักษณ์ปี 2027 ต่างจาก 2026 จึงแยกประเภท (production27 / pss27 / kcpl / stock) ให้ตรงกับ PDF ของแต่ละปี
// ปีใหม่: เพิ่มวันที่ลงใน COMPANY_MEETINGS / COMPANY_HOLIDAYS ได้เลย (รูปแบบ 'YYYY-MM-DD')
// หมายเหตุ: คอลัมน์ Description ในตารางวันหยุดของ PDF 2026 เรียงไม่ตรงกับวันที่ จึงแสดงเป็น "วันหยุดบริษัท" อย่างเดียว

const MEETING_TYPES = {
  production: { short: 'Production', label: 'Production meeting at Navanakorn Factory 2', color: '#00B050', shape: 'roundrect' },
  management: { short: 'Management', label: 'Management Meeting',                         color: '#8C3836', shape: 'rect' },
  gmp:        { short: 'GMP',        label: 'GMP Meeting Fac1, Fac2',                     color: '#FF0000', shape: 'circle' },
  kc:         { short: 'KC',         label: 'KC Meeting Fac1, Fac2',                      color: '#385D8A', shape: 'triangle' },
  pss:        { short: 'PSS',        label: 'PSS Meeting',                                color: '#C00000', shape: 'pentagon' },
  production27: { short: 'Production',  label: 'Production Meeting',             color: '#8A7A00', shape: 'fill', fill: '#FFFF00' },
  pss27:        { short: 'PSS',         label: 'PSS Meeting',                    color: '#007C8A', shape: 'fill', fill: '#66FFFF' },
  kcpl:         { short: 'KC / PL',     label: 'KC Meeting, PL Meeting',         color: '#385D8A', shape: 'triangle' },
  stock:        { short: 'Check stock', label: 'Check stock half year / End year', color: '#00B050', shape: 'rect' },
};

const COMPANY_MEETINGS = {
  production: ['2026-01-07','2026-02-04','2026-03-04','2026-04-03','2026-05-05','2026-06-04','2026-07-03','2026-08-04','2026-09-04','2026-10-05','2026-11-05','2026-12-03'],
  management: ['2026-01-12','2026-02-10','2026-03-10','2026-04-08','2026-05-07','2026-06-09','2026-07-07','2026-08-07','2026-09-08','2026-10-07','2026-11-10','2026-12-09'],
  gmp:        ['2026-01-14','2026-02-18','2026-03-18','2026-04-22','2026-05-20','2026-06-17','2026-07-15','2026-08-19','2026-09-16','2026-10-21','2026-11-18','2026-12-16'],
  kc:         ['2026-01-15','2026-02-19','2026-03-19','2026-04-23','2026-05-21','2026-06-18','2026-07-16','2026-08-20','2026-09-17','2026-10-22','2026-11-19','2026-12-17'],
  pss:        ['2026-01-20','2026-02-17','2026-03-17','2026-04-21','2026-05-19','2026-06-16','2026-07-21','2026-08-18','2026-09-15','2026-10-20','2026-11-17','2026-12-15'],
};
// ปี 2027
for (const [type, dates] of Object.entries({
  production27: ['2027-01-05','2027-02-03','2027-03-04','2027-04-06','2027-05-06','2027-06-04','2027-07-06','2027-08-04','2027-09-03','2027-10-05','2027-11-04','2027-12-03'],
  management: ['2027-01-08','2027-02-09','2027-03-09','2027-04-09','2027-05-10','2027-06-11','2027-07-09','2027-08-09','2027-09-09','2027-10-08','2027-11-09','2027-12-09'],
  gmp: ['2027-01-20','2027-03-17','2027-05-19','2027-07-21','2027-09-15','2027-11-17'],
  kcpl: ['2027-01-19','2027-02-17','2027-03-18','2027-04-20','2027-05-18','2027-06-17','2027-07-20','2027-08-19','2027-09-16','2027-10-19','2027-11-18','2027-12-15'],
  pss27: ['2027-01-19','2027-02-16','2027-03-16','2027-04-20','2027-05-18','2027-06-16','2027-07-20','2027-08-17','2027-09-20','2027-10-19','2027-11-16','2027-12-21'],
  stock: ['2027-06-30','2027-12-27'],
})) COMPANY_MEETINGS[type] = (COMPANY_MEETINGS[type] || []).concat(dates);

const COMPANY_HOLIDAYS = [
  '2026-01-01','2026-01-02','2026-04-06','2026-04-13','2026-04-14','2026-04-15','2026-04-16','2026-04-17',
  '2026-05-01','2026-06-01','2026-07-28','2026-07-29','2026-08-12','2026-10-13','2026-10-23',
  '2026-12-07','2026-12-10','2026-12-31',
  // 2027
  '2027-01-01','2027-02-22','2027-04-12','2027-04-13','2027-04-14','2027-04-15','2027-04-16','2027-05-03','2027-05-04','2027-06-03','2027-07-19','2027-07-28','2027-08-12','2027-10-13','2027-10-25','2027-12-29','2027-12-30','2027-12-31',
];

// วันหยุดนักขัตฤกษ์ที่บริษัทเปลี่ยนเป็นวันทำงาน
const COMPANY_WORKDAYS = ['2027-04-06','2027-05-20','2027-12-06','2027-12-10'];
const WORKDAY_SET = new Set(COMPANY_WORKDAYS);

// date -> [typeKey,...]
const MEETINGS_BY_DATE = {};
for (const [type, dates] of Object.entries(COMPANY_MEETINGS)) {
  for (const d of dates) (MEETINGS_BY_DATE[d] = MEETINGS_BY_DATE[d] || []).push(type);
}
const HOLIDAY_SET = new Set(COMPANY_HOLIDAYS);

function meetingShapeSvg(type, size) {
  const t = MEETING_TYPES[type]; if (!t) return '';
  const s = size || 11, c = t.color;
  const inner = {
    fill:      `<rect x="1.5" y="3" width="13" height="10" fill="${t.fill}" stroke="${c}" stroke-width="1.2"/>`,
    rect:      `<rect x="1.5" y="3" width="13" height="10" fill="none" stroke="${c}" stroke-width="2.4"/>`,
    roundrect: `<rect x="1.5" y="3" width="13" height="10" rx="3.5" fill="none" stroke="${c}" stroke-width="2"/>`,
    circle:    `<ellipse cx="8" cy="8" rx="6.5" ry="5.5" fill="none" stroke="${c}" stroke-width="2"/>`,
    triangle:  `<polygon points="8,2 14.5,14 1.5,14" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round"/>`,
    pentagon:  `<polygon points="8,1.8 14.5,6.6 12,14 4,14 1.5,6.6" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round"/>`,
  }[t.shape];
  return `<svg width="${s}" height="${s}" viewBox="0 0 16 16" aria-hidden="true" style="flex-shrink:0">${inner}</svg>`;
}
