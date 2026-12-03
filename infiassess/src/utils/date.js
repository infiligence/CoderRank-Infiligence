// Placement dates are Indian calendar dates, so "today" must be taken in
// Asia/Kolkata (toISOString() would give the UTC date).
const IST = 'Asia/Kolkata'

function istParts(date, options) {
  const parts = {}
  new Intl.DateTimeFormat('en-CA', { timeZone: IST, ...options })
    .formatToParts(date)
    .forEach(p => { parts[p.type] = p.value })
  return parts
}

// 'YYYY-MM-DD'
export function todayIST() {
  const p = istParts(new Date(), { year: 'numeric', month: '2-digit', day: '2-digit' })
  return `${p.year}-${p.month}-${p.day}`
}

// 'YYYY-MM-DD HH:mm' for a millisecond timestamp.
export function formatIST(ts) {
  const p = istParts(new Date(ts), {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}
