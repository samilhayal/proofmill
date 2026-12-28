# Ölçüm sonuçları

Düzenek: `bench/` (mini-shop, 5 görev, hakem testleri işçilere gösterilmez), `node bench/run.ts`.

## Tur 1–2 (2026-12-19)

- Düzenek: `bench/` (mini-shop projesi, 5 görev, işçilerin görmediği hakem testleri, `node bench/run.ts`).
  İki kol: proofmill ve aynı talebin tek codex çağrısı ("direct").
- 1. tur: proofmill 1/5, direct 2/5. Proofmill'in kayıpları motor hatalarıydı: agy salt-okunur kopya
  hatası, okunamayan JSON'da yedek yoktu, aynı hata tekrarında durmuyordu (bir görev 632k token).
- Düzeltmeler: agy okuma çağrıları atılabilir kopyada (paylaşılan git verisi değişirse çağrı
  reddedilir); okunamayan yapılandırılmış cevap bir kez yeniden sorulur, sonra politikanın sonraki
  basamağı; aynı başarısızlık iki kez gelirse iş durur ve kullanıcıya sorulur; görev başına token tavanı
  (düşük 200k, orta 350k, yüksek 600k); işçi talimatları dosyaları yalnız JSON içinde döndürür
  (agy'nin repro adımındaki JSON hatasının kökü buydu: 5'te 4 → 3'te 0).
- 2. tur (başarısız 4 görev, yalnız proofmill): 3/4. Birleşik: proofmill 4/5, direct 2/5; görev başına
  maliyet ikisinde de ~100k, doğru iş başına proofmill ~120k, direct ~250k. Direct'in 3 yanlış işi
  "bitti" diye geldi; Proofmill'in başarısızları "başarısız" diye geldi.
- Sınırlar: örnek küçük (5 görev, tek koşu), oynaklık yüksek; agy denetçi hiç bulgu vermedi, değeri
  ölçülmedi. Hesap dengeleme proje başına veritabanından okuyor; projeler arası ortak defter yok.
- Denetim (codex, 2 parça): 155.788 + 116.919 giriş token'ı; 11 gerçek bulgu düzeltildi (boş diff
  artefaktı, kanıt adımında yeniden sorma yoktu, tavan ilk turdan önce bakılmıyordu, tekrar
  imzası yalnız ilk satırdı, bench seçicileri doğrulanmıyordu, ölçüm diğer süreçlerin çağrılarını
  sayabiliyordu). Kritik bulgunun (okuma işçisinin kopya dışına yazabilmesi) asıl çözümü sandbox
  (§16a); şimdilik paylaşılan git verisi çağrıdan önce ve sonra karşılaştırılıyor.

## Dürüst değerlendirme (dış inceleme, 2026-12-19)

- Motor bu 5 görevin 1. turundaki hatalara göre düzeltildi, 2. tur aynı görevlerle ve yalnız
  proofmill kolunda koşuldu. Bu yüzden "4/5'e karşı 2/5" Proofmill'in üstün olduğunu kanıtlamaz.
- Kanıtlanan: Proofmill yanlış işi "bitti" diye teslim etmedi; tek codex'in 3 yanlış işi "bitti"
  diye geldi. Bu, motorun yapısından (gizli testler, temiz kopyada kontrol) gelir.
- Daha büyük sentetik ölçüm yapılmayacak; asıl ölçüm ilk gerçek uygulama.
- agy denetçi ölçülen hiçbir denetimde bulgu vermedi; politika v5'te GPT kodunu Claude Sonnet
  denetliyor.
