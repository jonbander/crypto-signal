// حالة السيرفر التلقائي للتداول الورقي — يقرأ data/paper-state.json من المستودع،
// حيث يثبّتها عامل GitHub Actions بعد كل مزامنة ساعية بلا تدخل بشري.
//
// المستودع خاص: لعرض حالة السيرفر من أي جهاز أضف رمز وصول للقراءة فقط
// (Fine-grained token — صلاحية Contents: Read على هذا المستودع) في متغير البيئة
// PAPER_STATE_TOKEN. بلا رمز يعمل المسار إذا كان المستودع عاماً، ويعيد state: null
// في الحالات الأخرى — وتبقى الواجهة تعمل بحساب الجهاز كالمعتاد.

import { connection, NextResponse } from 'next/server';
import { parseImportedPaper, type PaperState } from '@/lib/paper';

const REPO = process.env.PAPER_STATE_REPO ?? 'jonbander/crypto-signal';
const BRANCH = process.env.PAPER_STATE_BRANCH ?? 'main';
const FILE_PATH = process.env.PAPER_STATE_FILE ?? 'data/paper-state.json';
const TOKEN = process.env.PAPER_STATE_TOKEN ?? '';

export async function GET() {
  // اتصال حي عند كل طلب — بديل dynamic='force-dynamic' المتوافق مع cacheComponents
  await connection();
  const fetchedAt = Date.now();
  const url = `https://api.github.com/repos/${REPO}/contents/${FILE_PATH}?ref=${encodeURIComponent(BRANCH)}`;
  const headers: Record<string, string> = { Accept: 'application/vnd.github.raw' };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { headers, cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) {
      const reason =
        res.status === 404 ? 'no-state-yet' : TOKEN ? 'github-auth' : 'needs-token-or-private';
      return NextResponse.json({ state: null, fetchedAt, reason });
    }
    const state = parseImportedPaper(await res.text());
    return NextResponse.json({ state, fetchedAt, reason: state ? 'ok' : 'invalid' });
  } catch {
    return NextResponse.json({ state: null, fetchedAt, reason: 'fetch-failed' });
  } finally {
    clearTimeout(timer);
  }
}
