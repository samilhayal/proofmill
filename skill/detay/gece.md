# Gece düzeni: "yap, test et, ben uyuyorum"

Yatmadan önce, tek mesajda:

1. Plan ve parçalar hazır mı: `plan-check` HAZIR, `parcalar.json` commit edilmiş, `Seçilen yön` yazılı. Değilse önce bunlar.
2. Sabaha kadar cevabı gerekecek her şeyi şimdi sor (para, hesap, zevk). Bekleyen kararı olan parçayı sona koy.
3. `gece --repo D --dry`: kim yazacak, kim nöbet tutacak. Sonra arka planda `gece --repo D --hours 9`. Gece kodu her zaman işçiler
   yazar; kurulumda yazan `sohbet` olsa da seni beklemez.
   Başlarken yazdığı GitHub satırına bak: `!` varsa (depo yok, gitmemiş commit) yatmadan önce çöz; yoksa iş yalnız bu bilgisayarda kalır.
4. İzleme sayfasını bir kez aç: arka planda `panel --repo D --open`. Bilgisayar uyumamalı ve açık kalmalı; söyle.
5. **Sonra sen de uyu.** Bekleme, yoklama, "bitti mi" diye bakma: komut bitince haber gelir. Beklerken model çalıştırmak boşa token'dır.

Motor kendisi bekler. Nöbetçi (Sonnet) yalnız bir parça takılınca, bütün uygulamada eksik ya da 8 altı puan çıkınca ya da saatlerce hareket
olmayınca uyanır; kısa durum sayfasını okur. Çözemezse Opus'a sorulur. Hesap dolarsa iş öteki hesaba geçer; hepsi doluysa
motor açılacağı saate kadar uyur. Bilgisayar sorununda (program yok, internet kopuk, disk dolu) kod düzeltmeye çalışmaz: bekler, yeniden dener,
sabah özetine yazar. Denetimden kalan bulguları da kendisi ayırtır ve düzelttirir. Kullanıcının kararı sabaha kalır, gerisi sürer.

Sabah: `.proofmill/gece/sabah.md` dosyasını oku ve kısaca aktar: ne bitti, ne denendi, puanlar, ne kaldı, ondan ne gerekiyor (hepsi tek mesajda, şıklı).
Yarıda kesildiyse `gece --repo D` yeniden başlatma; önce `devam --repo D`.
