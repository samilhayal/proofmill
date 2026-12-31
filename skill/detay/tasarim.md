# Tasarım: araştırma, üç yön, seçim

Ekranı olan her yeni uygulamada zorunlu. Trendler sürekli değişir: bildiğinden değil, bugünkü listeden ve gerçek ekranlardan karar ver.

1. `trend --genre oyun --like "word puzzle"` (model çağırmaz): App Store'da yükselenler, Product Hunt, GitHub, Hacker News ve
   benzer uygulamaların ekran görüntüleri. Liste her gün saklanır; birkaç gün geçmeden "kaç sıra yükseldi" bilinmez.
   `--genre`: oyun, saglik, egitim, eglence, finans, uretkenlik, sosyal, yasam, fotograf, yemek, seyahat, muzik, alisveris, spor, haber, araclar, kitap.
2. `research --repo D --kind tasarim --like "word puzzle" --genre oyun "tek soru"`. Soruya kullanıcıyı, anı ve istenen hissi yaz.
   İki model aynı ekranlara ayrı ayrı bakar, sonra "bize uyar mı, neden?" diye birbirine bir kez itiraz eder.
   Sonuç: `tasarim-yonleri.md` (yönler) ve `tasarim.md` (kurallar).
3. **Üç yönü gerçek ekran yap.** En farklı üçünü seç. Her biri için `docs/proofmill/yonler/<ad>.html`: uygulamanın ilk ekranı, tek dosya,
   gerçek içerikle, hareketi ve dokunma tepkisi çalışır. Renk değiştirmek yön değildir: his, yerleşim ve hareket farklı olsun.
   `yonler --repo D` telefonda açar, resimlerini çeker, taşma ve fazla yazıyı söyler (model çağırmaz).
4. Resimleri kullanıcıya göster, şıklı sor; önerin ve nedeni bir cümle. "Hiçbiri" derse neyin itici geldiğini sor, yeniden yap.
5. Seçimi `tasarim.md` dosyasına yaz: `Seçilen yön: <ad>`. Bu satır olmadan motor ekran işini başlatmaz. Seçilen yönün renk, yazı, hareket ve
   dokunma kurallarını aynı dosyaya aktar, commit et.

**Az yazı.** Her yazı için sor: ikon, resim, renk, sayı ya da hareket bunu anlatır mı? Yalnız şunlar yazı kalır: anlamı belirsiz ikon,
para, silme, izin. İkonun ekran okuyucu adı hep olur. Robot ekran başına kelimeyi sayar (`proofmill.play.json`: `"words": {"max": 45}`);
okumak için olan yeri `"allow": ["article"]` ile ayır, sınırı yükseltme.
