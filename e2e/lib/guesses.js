import { execFileSync } from 'node:child_process'
import path from 'node:path'

/** Guesses that wait in Check, as the sorting model leaves them: { id: [category, subcategory, confidence] }. */
export function guessed(app, guesses) {
  const script = `
import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1], timeout=20)
for tid, (category, subcategory, confidence) in json.loads(sys.argv[2]).items():
    ids = [conn.execute("SELECT id FROM categories WHERE name = ?", (n,)).fetchone() for n in (category, subcategory)]
    conn.execute("UPDATE annotations SET category = ?, subcategory = ?, category_id = ?, subcategory_id = ?, "
                 "confidence = ?, source = 'llm' WHERE transaction_id = ?",
                 (category, subcategory, *(i and i[0] for i in ids), confidence, tid))
conn.commit()`
  execFileSync('python3', ['-c', script, path.join(app.dataDir, 'finance.db'), JSON.stringify(guesses)])
}
