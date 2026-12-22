# Claude Code'un yerleşik Workflow aracı ile karşılaştırma

> 2026-12-22'de Megaswarm 1.8.0 (`1623e58`) ile Claude Code'un yerleşik Workflow aracı karşılaştırıldı. Bulunan yedi zayıflık 1.9.0'da düzeldi. Gerekçeler `docs/decisions.md`'nin son bölümünde, açık kalanlar en alttadır.

## Özet

- **Motor olarak Megaswarm önde.** Cache, resume, replay, inspect ve Git ile doğrulanan teslim yerleşik araçta ya belgelenmemiş ya da daha dar.
- **En büyük açık görünürlüktü.** Ajanlar ölse de run "done" ve boş bir listeyle bitebiliyordu. Yerleşik araç her başarısız ajanı sebebiyle bildiriyor.
- **İkinci açık rehberdi.** Yerleşik rehber doğrulamayı toplu yaptırır ve "doğrulanamadı" ile "çürütüldü"yü ayırır.
- **Bakılmayan: cevap kalitesi.** "Aynı işte hangisi daha çok hata bulur" sorusu açık.

Yöntem: aynı deneme script'i iki araçta koştu, diskteki 14 gerçek run okundu (142 ajan) ve kod okunarak yazılan 65 iddianın her biri çalıştırılarak denendi. 44'ü doğrulandı, 21'i kısmen doğru çıktı.

## 1.9.0'da düzelen yedi madde

| Madde | Önceki davranış | Şimdi |
|---|---|---|
| Başarısız run temiz görünüyor | Bütün ajanlar ölse de sonuç yalnızca `{ status: "done", result }` | Sonuçta uyarı, ajan sayıları, kaybedilen ajanlar ve sebepleri |
| API ajanlarının araması yanlışlıkla "yok" diyor | `bash` içinde yolsuz `rg` her zaman "No matches" | Arama gerçek dosyalara bakar, `.gitignore`'a uyar, atladığını söyler |
| Süren ya da biten iş silinebiliyor | `gc --delete` çalışan ajanın worktree'sini siliyor | Canlı run'ın worktree'si "in use" diye atlanır; yazma aracı olmayan Codex ajanının değişikliği korunur |
| API ajanları çabuk ölüyor | Aşırı yükte yaklaşık 8 saniye | 3 dakikaya kadar artan bekleme, son turdan önce uyarı, her kesinti için bir devam hakkı |
| Resume eski cevabı uyarısız veriyor | Kod düzeltilse de eski bulgu dönüyor, ölen run "running" | Değişen dosyaların adıyla uyarı; ölen run `interrupted` ve resume komutuyla |
| Codex isteğe bağlı alanları uyduruyor | Bilinmeyen `line` için `0` | Alan boş kalabilir; raporlarda Codex'in bildirdiği model yazar |
| Rehber ve script uyumluluğu | Şüpheci diff'i görmüyor; `phases[].model` run'ı düşürüyor | Rehber boyut ve fiyatla başlar, doğrulayıcı diff'i alır; yerleşik araç için yazılmış script'ler koşar |

## Megaswarm'ın önde olduğu yerler

- **Cache içeriğe bağlı.** Bir prompt değişince yalnızca o ajan ve ona bağlı olanlar yeniden koşar. Yerleşikte ilk değişiklikten sonraki her çağrı yeniden koşar.
- **Resume oturumlar arası.** Yerleşikte yalnızca aynı oturumda.
- **Gözlem ve tekrar:** `replay`, `inspect`, `viz`, `eval`, çalışan ajana mesaj.
- **Teslim Git'ten doğrulanıyor.** Ajanın "bitti" demesi yetmiyor.
- **Bağlam küçük.** Codex dışındaki bir ajan yaklaşık 550 token'la başlıyor (karakter sayısından tahmin).
- **Birden çok sağlayıcı** aynı run'da.

## Açık kalanlar

Sıra önem sırası değildir.

- **Yetenek:** ajanlara web ve MCP araçları (`docs/decisions.md` veri sızdırma riskini gerekçe gösteriyor, isteğe bağlı kalmalı), run düzeyinde `effort`, MCP'de run başına bütçe, kayıtlı workflow'ların araç açıklamasında listelenmesi, script'te `console.log`, alt klasörlerdeki `CLAUDE.md` ve `AGENTS.md`, salt okunur `bash`'te `git blame`.
- **Dayanıklılık:** uzun istekler için streaming, `refusal` için yedek model, şemaya uymayan Codex cevabı için ikinci deneme, sessiz kalan Codex ajanı için süre sınırı, durdurulan yazıcının arkada kalan komutları, API'nin reddedeceği şemayı iş yapılmadan önce yakalamak.
- **Gözlem:** ajan başına tam döküm dosyası, çok sayıda hatada kısalan `inspect`, çok uzun sonuçta dosya yolu, yazıcıların görmediği commit'siz dosyalar için uyarı, boş commit'i yakalamak.
- **CLI:** `megaswarm run` yalnızca `ANTHROPIC_API_KEY`'e bakıyor; SDK başka kimlikleri de kabul ediyor.
- **Ölçüm:** varsayılan `two-stage` modu en pahalısı, değiştirmek için kalite karşılaştırması gerekir. `eval` vaka başına tek deneme yapıyor, gürültüyü değişiklikten ayıramıyor.
