/**
 * Unit tests for mergeAnswerChunk() against streaming + block-deliver duplicates.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
register("./mock-client-loader.mjs", import.meta.url);

const { mergeAnswerChunk } = await import("../dist/src/channel.js");

// 1. Exact case from 12:20 / 12:30: partial streamed full answer, then core
//    delivered paragraph 1 and paragraph 2 as separate blocks.
{
  const part1 =
    "Да, она угадала — **дело именно в Telegram Premium**.\n\n" +
    "На скриншоте горит перебор лимита символов в подписи к медиафайлам.\n\n" +
    "1. **Разделить на два сообщения:** выложить 5 фото, а следом текст.";
  const part2 =
    "\n2. **Если фото одно:** можно залить картинку и выбрать «Перенести медиа вверх». " +
    "Но для альбома из 5 фото этот трюк не работает — только два поста или Premium.";
  const full = `${part1}\n${part2}`;

  let acc = full;
  acc = mergeAnswerChunk(acc, part1, false);
  assert.equal(acc, full, "first block slice must not alter or duplicate full text");

  acc = mergeAnswerChunk(acc, part2, false);
  assert.equal(acc, full, "trailing block slice must not be appended again");
}

// 2. Normalized containment when newline/whitespace differs between partial and block
{
  const full = "Первый абзац ответа достаточно длинный для проверки.\n\nВторой абзац тоже длинный и важный для проверки дублей.";
  const block2Collapsed = "Второй абзац тоже длинный и важный для проверки дублей.";
  const acc = mergeAnswerChunk(full, block2Collapsed, false);
  assert.equal(acc, full, "collapsed whitespace slice must be recognized as contained");
}

// 3. Real multi-block delivery without prior full partial still merges with \n\n
{
  const b1 = "Первый блок ответа: описание причины сбоя и диагностика.";
  const b2 = "Второй блок ответа: что именно было исправлено на сервере.";
  const acc = mergeAnswerChunk(b1, b2, false);
  assert.equal(acc, `${b1}\n\n${b2}`, "distinct blocks must still join with blank line");
}

// 4. Suffix-prefix overlap appends only unseen tail
{
  const a = "Начало длинного текста ответа заканчивается общей фразой про проверку";
  const b = "заканчивается общей фразой про проверку и новым продолжением.";
  const acc = mergeAnswerChunk(a, b, false);
  assert.equal(
    acc,
    "Начало длинного текста ответа заканчивается общей фразой про проверку и новым продолжением.",
    "overlapping suffix/prefix must merge cleanly without duplicate",
  );
}

// 5. Short re-projection (>60% shared prefix) replaces/keeps longer instead of appending
{
  const a = "Короткий ответ: всё готово, нода работает.";
  const b = "Короткий ответ: всё готово, нода работает стабильно.";
  const acc = mergeAnswerChunk(a, b, false);
  assert.equal(acc, b, "short re-projection must pick longer frame");
}

console.log("merge-chunk tests passed (5/5)");
