# Impost

Ett sällskapsspel om bluff, mord och misstanke – spelat på riktigt, med mobilen som verktyg.

**Spela:** öppna sidan på GitHub Pages i mobilen. En person hostar och får en kod på fyra tecken, övriga skriver in koden.

## Så funkar det

1. Hosten väljer antal impostors, sheriffer, egna roller och alla tider.
2. Alla tar ett porträtt med kameran och skriver sitt namn.
3. Håll på 3D-kortet för att se din roll. Släpp – kortet vänds tillbaka och du är låst.
4. Mingla. Timern (oxblod som sjunker) räknar ned till det obligatoriska mötet.
5. Impostorn ser vem som står nära (GPS) och kan döda med jämna mellanrum. Offrets skärm blinkar rött.
6. Nödmöte: ett per person, tidigast två minuter in i rundan. Allas skärmar blinkar "Nödmöte!" tills hosten trycker "Starta möte" vid bordet (om hosten är borta kan någon annan starta efter 20 s).
7. På mötet: diskutera, svep bland porträttkorten och rösta ("Rösta" → "Säker?"). Gå sedan laget runt och håll på ditt kort för att visa rösten.
8. Resultatet: topp 3 i ett diagram, den utröstades bild landar på ett kort som vänds och visar rollen, och bilden krossas på väggen med alla spelare.

## Teknik

- Statisk sida (HTML/CSS/JS-moduler), inget byggsteg – fungerar direkt på GitHub Pages.
- Peer-to-peer via WebRTC ([PeerJS](https://peerjs.com), MIT, ligger i `vendor/`). PeerJS publika server används bara för att koppla ihop telefonerna.
- **Reserv-relä:** parallellt går alla meddelanden även via fyra publika MQTT-mäklare (EMQX, HiveMQ, Mosquitto, shiftr.io – samma lista som [Trystero](https://github.com/dmotz/trystero) använder). Räcker att en av dem svarar. Allt krypteras med AES-GCM och en nyckel från spelkoden. Det gör att spelet fungerar även när PeerJS-servern är seg (se [peerjs#1350](https://github.com/peers/peerjs/issues/1350)) eller när mobilnätet stoppar WebRTC.
- **Anslutningstest:** knappen "Testa anslutningen" på startsidan (och i menyn) testar signalservern, STUN, TURN och varje relä för sig.
- Alla telefoner kopplas till varandra (mesh) och delar en händelselogg. Varje telefon räknar fram samma spelläge ur loggen + klockan, så timern och fasbytena fortsätter även om hostens mobil är avstängd. När hosten öppnar appen igen återansluter den automatiskt och hämtar det den missat.
- Spelet sparas i `localStorage`, så en omladdad sida fortsätter där den var.

## Bra att veta

- GPS i mobiler är ungefär ±5–15 m utomhus och sämre inomhus. Mordavståndet går att ställa in, och närhetskravet kan stängas av.
- Håll skärmen tänd under spelet (appen ber om det där det stöds). En släckt skärm pausar appen tills den öppnas igen.
- Testa lokalt med egen signalserver: `?ps=127.0.0.1:9000`. Egna reläer: `?relay=ws://127.0.0.1:9001`. Stäng av en väg: `?relay=off` eller `?p2p=off`.
