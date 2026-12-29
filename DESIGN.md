# Proofmill — tasarım

> Kısa ve güncel tutulur (en fazla ~10 KB). Ölçümler: `bench/RESULTS.md`.

## Amaç

Kullanıcı bir fikir getirir, olgunlaşmamış da olabilir, ve tek bir modelle konuşur. O model fikri sorularla ve
modeller arası tartışmayla netleştirip tek sayfalık bir anlaşmaya bağlar; sonra ustabaşı olur: işi böler, ajanları
çalıştırır, sonuçları birleştirir. Testleri koddan önce kodu yazmayan model yazar, işi de o denetler, motor her şeyi
ölçerek doğrular. Yanlış iş "bitti" diye teslim edilmez.

## İlkeler

1. **Doğrulama koddadır, modelin sözünde değil.** Önce test, test kilidi, gizli testler, temiz
   kopyada son kontrol: bunları motor zorlar.
2. **Kimse kendi işini denetlemez.** Üreten ile denetleyen farklı aileden olur. Tek üyelikte aynı ailenin
   başka oturumu ve modeli denetler; raporda bunun daha zayıf olduğu yazar.
3. **Kanıt, oylama değil.** Ciddi bir bulgu ancak onu gösteren başarısız bir testle kodu
   değiştirir. Denetçi kodu kendisi değiştirmez. Fikirdeki ayrılıklar ortalanmaz, kullanıcıya gider.
4. **Önce makine, sonra model.** Testler, lint ve derleme model denetiminden önce çalışır.
5. **Yasaklar araçla uygulanır.** Push, deploy, canlı veritabanı, sırlar ve engelli projeler
   kapalıdır; motor reddeder.
6. **Sade kal.** Yeni özellik ancak gerçek kullanımda bir acı doğurursa eklenir.

## Kurulum ve roller

`setup` (`src/setup/`) hesapları ve modelleri token harcamadan bulur, `config/models.json`'daki genel bilgiden bir
tablo önerir ve tek ekranda gösterir. Kaydedilen `~/.proofmill/settings.json` her şeyin tek kaynağıdır: hesaplar, roller,
kullanım seviyesi, günlük sınır, aynı anda kaç işçi, dokunulmayacak projeler. Dosya yoksa ya da bozuksa motor çalışmaz.
**Kaydetmek sürekli izindir;** iş sırasında çağrı başına onay yoktur.

| İş | Birkaç aile varsa | Tek üyelik varsa |
|---|---|---|
| Kod | Konuşulan model; ekip işinde günlük model | Konuşulan model; ekip işinde günlük model (Sonnet) |
| Testler, kod denetimi, plan denetimi | Kodu yazmayan aile | Güçlü model (Opus), ayrı oturumda |
| İkinci göz (plan, testler, denetim) ve güvenlik denetimi | Üçüncü aile; yoksa ilk denetçinin ailesinden başka model | Öteki model |
| Fikir | Her aile bir ses | Farklı yerden bakan üç ses |

Kullanıcı her işi değiştirebilir (`kod=claude:opus*3`). Eşdeğer işlerde sırayı kullanım payı belirler; testte,
denetimde ve zor kodda belirlemez. Yüksek efor hiçbir işte ilk seçenek değildir.

**Model seçimi** geliştirme başlarken proje için de yapılır (`modeller --repo X`): resim, yazı, kritik iş, yedek sırası, üst sınır, yasak modeller.
Proje tablosu `.proofmill/modeller.json` dosyasında durur, git'e girmez. Hesaplar, günlük sınır, engelli projeler ve yasaklar hep kurulumun
bugünkü hâlinden gelir. Yasak ve üst sınır tablonun değil dağıtıcının işidir (`router/limits.ts`): elle değiştirilmiş ya da eski bir tablo da
onları aşamaz. Aileler arası karşılaştırma üç düzeyle yapılır (`config/models.json`, `levels`); tanınmayan model en güçlü sayılır.

## Bir görevin akışı (`proofmill run`)

Motor: `src/engine/task.ts` sırayı yürütür, aşamalar `src/engine/stages/` altında.

1. **Hazırlık:** görev için ayrı bir git worktree, proje kontrollerinin (gates) taban ölçümü.
2. **Önce testler** (`tests-first`): kodu yazmayacak aile tek çağrıda görünür testleri, gizli testleri
   ve projede `proofmill.play.json` varsa robotun oynayacağı ekran akışlarını yazar. Görünür testler ve
   akışlar mevcut kodda yeni başarısız olmalı; gizliler repo dışında saklanır. Düşük riskli ekran
   işinde kabulü yalnız robot akışları verir. Hata ayıklamada yeniden üretme testi ve kök neden.
   Ardından ağaçtaki her test ve akış kilitlenir.
   Orta riskten başlayarak ikinci model yazana neyi unuttuğunu ve neyi yanlış yazdığını söyler, yazan her maddeyi bir kez
   kabul eder ya da gerekçeyle reddeder; hiçbir test zayıflatılamaz. Testler tartışmadan önce atılabilir kopyada tip kontrolünden geçer;
   tip hataları aynı cevapta düzelir. Düzeltmeler bütün dosya değil, küçük değişiklik olarak gelir (`tests/edits.ts`). Token tavanının %60'ı dolunca tartışma kapanır.
3. **Üretim** (`produce`): işçi yazar, bütün kontroller taban ölçümüne göre koşar. Kontrollere
   her işte modelsiz bir temizlik kapısı dahildir (`gates/hygiene.ts`): bilinen güvenlik açıkları,
   kopyalanmış kod, kullanılmayan yeni dışa aktarım. Başarısız tur yalnız hata özetini alır; aynı
   hata iki kez gelirse iş durur. Token tavanı: düşük 200k, orta 350k, yüksek 600k (önbellekli token onda bir sayılır). İşçinin sınırı dolarsa
   tablodaki sıradaki, aynı kopyada kaldığı yerden sürdürür; testleri yazan aile kodu devralmaz.
   Aynı projede iki ya da daha çok görevde takılınan kural sonraki işçiye baştan söylenir (`lessons.ts`, modelsiz).
4. **Gizli testler** (`hidden`): üretilen commit'te koşar, geçmezse bir genelleme turu. Hata
   ayıklamada geri alma kanıtı.
5. **Kör denetim** (`review`): denetçi üreticinin yorumunu görmez. Ciddi bulgunun testini aynı cevapta
   yazar, motor koşar; başarısız olan test bulguyu kanıtlar, kanıtlananlar bir turda düzeltilip
   yeniden doğrulanır. Küçük ve düşük
   riskli değişiklik (`--size S`, git'in saydığı en fazla 2 kaynak dosya ve 80 satır) denetimi atlar.
   Orta riskten başlayarak ikinci bir model ayrıca denetler, yüksek riskte güvenlik merceğiyle (hiçbir zaman
   üreticinin ailesinden değil, tek üyelik dışında); bulgular birleştirilir, aynı yer tek sayılır. Yüksek riskte
   ikinci denetim yapılamazsa karar kullanıcıya kalır, ortada tek denetimle sürer.
   Birinin testle gösteremediği ciddi bulguyu öteki bir kez çürütmeye ya da testini yazmaya çalışır (`rebut`). Oy
   yoktur: kodu yalnız başarısız test değiştirir; bulgu ancak kendi testi geçer ve öteki model de çürütürse düşer.
6. **Son kontrol** (`final`): tam o commit, temiz bir kopyada bütün kontrollerden geçer.
7. **Teslim:** yerel `proofmill/task-N` dalı ve `.proofmill/reports/task-N.md` raporu.

Durumlar: `tamamlandi` (her şey doğrulandı), `beklemede` (karar kullanıcıda), `dogrulanmadi`
(iş var ama doğrulanamadı), `basarisiz` (iş yapılamadı).

### Plan kuralları, ortak kararlar, plana dönüş (`rules.ts`, `stages/replan.ts`)

- Plandaki `- K1: ...` satırları numaralı kuraldır. Görev `--rules` ile kurallarını söyler; adında o numarayı taşıyan görünür bir test
  ya da robot akışı yoksa yazara bir kez sorulur, hâlâ yoksa kod yazılmadan durur. Sonunda temiz kopyada o deneme koşmuş ve geçmiş
  olmalı. Eşleştirmeyi motor yapar. Denemenin kuralı gerçekten ölçüp ölçmediği testleri okuyan ikinci modelin işidir.
- `docs/proofmill/kararlar.md` testi, kodu ve denetimi yapan her modele gider. Plan ve kararlar testlerle birlikte kilitlidir.
  Yazan zorunlu bir ortak karar verirse `DECISION:` satırıyla bildirir; ekipte birleşen parçanın kararları sonrakilere geçer.
- Aynı hata iki kez dönünce ya da turlar bitince üreticinin ailesinden olmayan bir model bakar: kod yanlışsa bir tur daha, istek ya da
  test yanlışsa `beklemede` ve düzeltilecek cümle. Görev başına bir kez. Gizli testleri görmez.

### Kaldığı yerden devam (`checkpoint.ts`)

Her aşamanın sonunda durum `state.db` içine, commit'ler `refs/proofmill/task-N` altına yazılır: testler, kod, kanıtlanan bulgular,
denetim. `devam` eski klasördeki yarım dosyaları bir commit'e alır, yeni kopyayı başlangıç commit'inde açar, başlangıç ölçümünü
yeniden yapar, sonra son biten aşamaya döner. Kayıttaki "geçti" sözüne güvenmez, denemeleri yeniden koşar. Gizli testler yoksa ya da
değişmişse sürmez. Kaydı bir süreç tutar ve dakikada bir yeniler; o yaşarken başkası alamaz. Bütçe sıfırlanmaz.

## Ekip (`proofmill ekip`)

`src/engine/team.ts`, `docs/proofmill/parcalar.json` listesini okur ve parçaları varsayılan olarak sırayla yaptırır: tutarlılık
hızdan önce gelir. Aynı anda yazmak, kullanıcı isterse ya da parçalar gerçekten ayrıysa açılır (`--parallel`).

- Her parça yukarıdaki akışın tamamından ayrı bir kopyada geçer; işçi yan işleri ve onların dosyalarını bilir.
- Aynı dosya ya da klasörü yazan parçalar (`files`) aynı anda çalışmaz; `after` bekleneni söyler.
- Biten parça `proofmill/ekip-N` dalına eklenir ve bütün kontroller orada yeniden koşar: tek başına çalışan iki parça
  birlikte bozulabilir. Çakışan ya da birlikte bozan parça kendi dalında kalır, rapor kalanları sürdüren komutu verir.
- Kullanıcının dalına dokunulmaz.

## Teslim (`proofmill deliver`, `deliver.ts`)

Bitince ne olacağını kullanıcı baştan, anlaşmadaki `Teslim:` satırıyla seçer: `dal`, `birlestir`, `gonder`. Satır ana daldan okunur;
işin kendisi değiştirirse teslim edilmez. Motor yalnız geçen commit'i alır (`verified` tablosu), ana dalın bugünkü hâliyle birleştirip
bütün kontrolleri yeniden koşar. Göndermek için ayrıca: her kuralın geçen denemesi, kırmızı kontrol olmaması, commit geçmişinde sır
olmaması, kullanıcının gönderilmemiş commit'i olmaması. Yüksek risk `--approved` ister. Push hiçbir zaman zorlanmaz ve kullanıcının
kendi git ayarı ve kancalarıyla yapılır. Olmayan her durumda hiçbir dal oynamaz, neden yazılır. Önce uzak dal, sonra yerel dal ilerler.

## Kaynak yönetimi

- **Ortak defter** (`~/.proofmill/ledger.db`): her projenin her model çağrısı, önbellekli tokenlar ayrı.
- **Codex hesap dengeleme:** her hesabın kendi oturum kayıtlarından gerçek 5 saatlik ve haftalık
  doluluk okunur (yetki dosyaları asla okunmaz); %95 ve %98 üstündeki hesap atlanır.
- **Kullanım seviyesi:** `koru` günde 10 çağrı ve 400k, `normal` 40 çağrı ve 1,5M token, `bol` sınırsız. Sınırı dolan
  hesap ya da model atlanır, iş durmaz.
- **Çağrı bütçesi:** görev başına çağrı sayısı; üretim doğrulama payını yiyemez.

## Güvenlik

- İşçilere sır verilmez: ortam değişkenleri izin listesiyle geçer, `.env*` bağlama girmez.
  Kullanıcının MCP sunucuları işçilere kapalı: codex ve claude kullanıcı ayarını yok sayar, agy
  çağrısında `mcp(*)` reddedilir. agy promptu standart girişten alır (komut satırı sınırı yok).
  Bağlama giden metinde ve izlenen dosyalarda sır taraması: önce kendi kısa listemiz, sonra
  gitleaks (kuruluysa; `~/.proofmill/bin` ya da PATH). gitleaks örnek görünen değerleri bilerek
  atladığı için kendi listemiz taban olarak kalır.
- Test sayısı koşucunun kendi JSON raporundan okunur (jest `--json`, node:test için motorun
  yazdığı küçük raporlayıcı); düz olmayan betiklerde ve diğer koşucularda konsol metni okunur.
- Her işçi kendi git ayar dosyasıyla çalışır (`GIT_CONFIG_GLOBAL`): kanca push'u reddeder, kayıtlı
  kimlik bilgisi yoktur. Kullanıcının kendi git ayarı değişmez.
- Okuma çağrıları atılabilir kopyada çalışır; paylaşılan git verisi çağrıdan önce ve sonra
  karşılaştırılır.
- MCP işçilerde kapalı.
- **Sınır:** bu tam bir sandbox değildir; işçiler kullanıcının dosya erişimiyle çalışır.
  Kurulumda `yasak` denen projeler reddedilir; bu liste yalnız büyür, kurulum onu kendiliğinden kısaltmaz.

## Komutlar

| Komut | Ne yapar |
|---|---|
| `setup [--save] ["kod=claude:opus*3 …"]` | Hesapları bulur, tabloyu gösterir, kaydeder |
| `status`, `doctor [--izin]` | Doluluk, günlük sınır, süren çağrılar · hesaplar komut çalıştırıp dosya yazabiliyor mu |
| `idea`, `research`, `plan-check`, `look` (`--repo X`) | Kör fikir tartışması · kaynaklı araştırma · planı iki modelin ayrı denetlemesi (`--answers F`: planlayanın cevabı) · ekran görüntüsünü değerlendirme |
| `new DIR --title "Ad"` | Testli, robotlu web iskeleti |
| `gates --repo X [--check] [--save]` | Projenin kontrollerini gösterir, koşar, sabitler |
| `run <quick\|feature\|debug> --repo X [--risk] [--size S] [--ui] [--by sohbet\|isci] [--dry] "talep"` | Bir görev; `--dry` yalnız kimin çağrılacağını gösterir |
| `ekip --repo X [--parts F] [--base REF] [--only a,b] [--parallel N] [--dry]` | Parçalar sırayla; `--parallel` ile aynı anda |
| `done --repo X --task N "rapor"` | Sohbetin yazdığı kodu bekleyen göreve geri verir |
| `play --repo X` | Robot kullanıcı: akışlar ve rastgele dokunmalar, telefon ve masaüstü boyunda; kesilen, ezilen, erişilemeyen resim, yazı ve düğme |
| `modeller --repo X [--save] ["seçimler"]` | Bu projenin modelleri |
| `uret --repo X --kind gorsel\|metin` | Seçilen modelle resim ya da yazı |
| `kontrol --repo X [--base REF]` | Küçük değişiklikten sonra: önceki ve şimdiki hâl, ekranlar yan yana, modelsiz |
| `devam --repo X [--task N\|--ekip N]` | Yarıda kalan işi son biten aşamadan sürdürür |
| `kurallar --repo X` | Planın hangi kuralının geçen denemesi var |
| `deliver --repo X --task N\|--ekip N [--approved]` | Biten işi anlaşmadaki `Teslim:` satırına göre teslim eder |
| `tasks --repo X [--abandon N]` | Görevler, yarıda kalanlar |
| `review [--paths] [--pack N] [--out F] "talep"` | Proofmill'in kendi değişikliklerinin kör denetimi |

Günlük kullanım komutla değil, Claude Code ya da Codex sohbetindeki `proofmill` skill'iyle olur (`skill/SKILL.md`, kurulum yerleştirir).

## Bilinen sınırlar ve sıradakiler

- Testlerini tek tek adlandırmayan bir koşucuda (vitest, pytest, go, cargo) kural eşlemesi dosyadaki adlara bakar; yalnız hepsi koşup geçtiyse sayar.
- Kesilen bir denetim baştan yapılır; testle kanıtlanmış ama kaydı yetişmemiş bulgu görevi bekletir.

- Akış bir gerçek uygulamada ölçüldü (2026-12-29); o ölçümden çıkan düzeltmeler ikinci bir işte henüz denenmedi. Ölçü çalışan uygulama, süre ve token;
  doğrudan tek modeli geçemezse Proofmill bırakılır.
- Ekip modu ve tek üyelik düzeni senaryolu işçilerle denendi, gerçek modelle değil.
- Testi olmayan projede çalışmaz; iskelet test altyapısını ilk günden ekler.
- Robotun akışları tek bir çalışan uygulamayı paylaşır: verisini sunucuda tutan projede birbirini etkileyebilir. 4xx dönen
  her istek sorun sayılır. Yerel uygulamanın dışarıya yönlendirdiği (307/308) bir yazma isteği engellenmez.
- Token tavanı turlar arasında bakılır, tek bir çağrıyı ortasında kesmez.
- Robot yalnız bir akışın gittiği ekranı görür; canvas içine çizilen yazıyı okuyamaz.
- Sohbetin kendi modeli tabloya bağlı değildir; motor onu seçemez, yalnız kendi başlattıklarını sınırlar.
- Robot telefon uygulamasının yalnız web sürümünü dener.
- Temizlik kapısı bir güvenlik tarayıcısının yerini tutmaz; bilinen birkaç kalıbı yakalar.
- Sandbox yok; gizli testler gözden saklı ama erişilemez değil.
- "Proofmill tek modelden iyidir" iddiası kanıtlanmadı (`bench/RESULTS.md`); kanıtlanan, yanlış
  işin "bitti" diye geçmemesi.
