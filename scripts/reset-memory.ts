// كتابة نسخة تصفّر للذاكرة (بلا إشارات) مع بطاقة ارتباط النموذج + السجل المقروء المطابق.
// تُرفع هذه النسخة إلى المستودع لتمحو أي بيانات سابقة مشتبه بتلوثها بمحاكاة قديمة،
// ويتولى مجمع الذاكرة الصارم بناءها من جديد من شموع Binance الحقيقية فقط.
import { writeFileSync } from 'node:fs';
import { MemoryStore } from '../lib/memory';

async function main() {
  const reset = {
    version: 1,
    updatedAt: Date.now(),
    coins: {},
    model: MemoryStore.modelMeta(),
  };
  writeFileSync('data/memory.json', JSON.stringify(reset), 'utf8');
  writeFileSync('data/MEMORY.md', await MemoryStore.memoryMarkdown(), 'utf8');
  console.log('reset memory.json + MEMORY.md written (empty store, model card attached)');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
