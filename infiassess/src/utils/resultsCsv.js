// Builds the results CSV from data the drive page has already loaded.
import { formatIST } from './date'

const HEADERS = [
  'Rank', 'Name', 'Department', 'Roll No', 'Status', 'Logical marks', 'Problem marks',
  'Coding marks', 'Coding pending count', 'Total', 'Max', '%', 'Time taken (mm:ss)',
  'Tab-away count', 'Paste count', 'Submitted at (IST)',
]

function escapeCell(value) {
  let s = value == null ? '' : String(value)
  // Candidate-typed text must not be run as a formula by Excel / Sheets.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function mmss(ms) {
  if (!ms || ms < 0) return ''
  const total = Math.round(ms / 1000)
  const pad = n => String(n).padStart(2, '0')
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`
}

// candidates: rows with round1Status, round1Data and round1Score (gradeRound1).
export function buildResultsCsv(candidates, statusLabel) {
  const isRanked = c => c.round1Status === 'submitted' && c.round1Score && c.round1Score.maxMarks > 0
  const ranked = candidates.filter(isRanked).sort((a, b) => b.round1Score.marks - a.round1Score.marks)
  const unranked = candidates.filter(c => !isRanked(c))

  const rows = ranked.concat(unranked).map((c, i) => {
    const score = c.round1Score
    const sub = c.round1Data || {}
    const monitoring = sub.monitoringSummary || {}
    const sections = (score && score.sections) || {}
    const marks = key => (score ? (sections[key] ? sections[key].marks : 0) : '')
    return [
      i < ranked.length ? i + 1 : '',
      c.name,
      c.department,
      c.rollNumber,
      statusLabel(c),
      marks('logical'),
      marks('problem'),
      marks('coding'),
      score ? Object.values(sections).reduce((n, s) => n + (s.pending || 0), 0) : '',
      score ? score.marks : '',
      score ? score.maxMarks : '',
      score && score.maxMarks ? Math.round((score.marks / score.maxMarks) * 100) : '',
      sub.startTime && sub.submitTime ? mmss(sub.submitTime - sub.startTime) : '',
      monitoring.totalTabSwitches,
      monitoring.totalPastes,
      sub.submitTime ? formatIST(sub.submitTime) : '',
    ]
  })

  // BOM so Excel reads the file as UTF-8.
  return '\uFEFF' + [HEADERS].concat(rows).map(r => r.map(escapeCell).join(',')).join('\r\n') + '\r\n'
}
