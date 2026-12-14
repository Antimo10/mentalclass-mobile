/* =====================================================================
   MentalClass · Notifiche giornaliere (solo versione app da store)
   ---------------------------------------------------------------------
   Programma sul telefono le notifiche con frasi, pensieri, dizionario e
   oroscopo, distribuite in modo uniforme nella fascia scelta dall'utente. Funzionano anche
   ad app chiusa, senza bisogno di un server (notifiche "locali").

   COME FUNZIONA
   Il telefono non può programmare notifiche all'infinito: iOS ne tiene
   al massimo ~64 in coda. Quindi programmiamo i PROSSIMI 14 GIORNI ogni
   volta che l'utente apre l'app. Alla riapertura successiva, ne
   programmiamo altri 14 con contenuti freschi. Così la coda resta sempre
   piena senza superare i limiti.

   Nel browser (sito) questo file non fa nulla: le notifiche locali sono
   una funzione del telefono, non del web.
   ===================================================================== */

(function () {
  "use strict";

  var GIORNI_DA_PROGRAMMARE = 14;
  var CANALE = "mentalclass-giornaliere";

  /* Il plugin arriva solo dentro l'app Capacitor. Nel browser è assente. */
  function plugin() {
    try {
      return window.Capacitor &&
             window.Capacitor.Plugins &&
             window.Capacitor.Plugins.LocalNotifications;
    } catch (e) { return null; }
  }

  function eApp() {
    return !!(window.Capacitor &&
              window.Capacitor.isNativePlatform &&
              window.Capacitor.isNativePlatform());
  }

  /* "08:00" -> 8 ; "18:30" -> 18 (prendiamo l'ora della fascia di inizio) */
  function oraDa(fascia) {
    var h = parseInt(String(fascia || "09:00").slice(0, 2), 10);
    return isNaN(h) ? 9 : h;
  }

  function minutiDa(str, deflt){
    if(!str) return deflt;
    var pz = String(str).split(':');
    var h = parseInt(pz[0],10), m = parseInt(pz[1]||'0',10);
    if(isNaN(h)) return deflt;
    return h*60 + (isNaN(m)?0:m);
  }

  /* ---- Orari sempre sul fuso di Roma, qualunque sia il fuso del telefono ---- */
  function partiRoma(d){
    var f = new Intl.DateTimeFormat("en-US", { timeZone:"Europe/Rome", year:"numeric", month:"2-digit", day:"2-digit",
      hour:"2-digit", minute:"2-digit", second:"2-digit", hour12:false });
    var o = {};
    f.formatToParts(d).forEach(function (x) { o[x.type] = x.value; });
    return { y:+o.year, mo:+o.month - 1, d:+o.day, h:(+o.hour) % 24, mi:+o.minute, s:+o.second };
  }
  /* l'istante esatto in cui a Roma sono le h:mi del giorno indicato */
  function dataRoma(y, mo, d, h, mi) {
    var voluto = Date.UTC(y, mo, d, h, mi, 0), t = voluto;
    for (var k = 0; k < 2; k++) {
      var p = partiRoma(new Date(t));
      t -= Date.UTC(p.y, p.mo, p.d, p.h, p.mi, p.s) - voluto;
    }
    return new Date(t);
  }
  function dataRomaDaStringa(ds, h, mi) {
    var x = String(ds).slice(0, 10).split("-");
    return dataRoma(+x[0], +x[1] - 1, +x[2], h, mi);
  }

  var MCN = {

    /* Chiede il permesso di inviare notifiche. Da chiamare una volta,
       tipicamente dopo che l'utente ha scelto la fascia oraria. */
    chiediPermesso: async function () {
      var p = plugin();
      if (!p) return false;
      try {
        var stato = await p.requestPermissions();
        return stato && stato.display === "granted";
      } catch (e) { return false; }
    },

    /* Cuore del sistema: cancella le notifiche vecchie e ne programma
       di nuove per i prossimi giorni.
       - contenuti: { frasi:[...], pensiero:{}, dizionario:{}, oroscopo:{} }
       - oraInizio: la fascia scelta, es. "08:00"
    */
    riprogramma: async function (contenuti, oraInizio, oraFine, perGiorno) {
      var p = plugin();
      if (!p || !eApp()) return;

      /* 1. pulisco le notifiche già in coda (evito doppioni) */
      /* cancello solo le frasi (id 1000-1999): promemoria sfide, riepilogo e novita' restano */
      try {
        var inCoda = await p.getPending();
        var mie = (inCoda && inCoda.notifications || []).filter(function (n) { return n.id >= 1000 && n.id < 2000; });
        if (mie.length) await p.cancel({ notifications: mie });
      } catch (e) {}

      /* 2. preparo la lista dei contenuti da ruotare */
      var frasi = (contenuti && contenuti.frasi) || [];
      if (!frasi.length) return;   /* senza frasi non programmo nulla */

      /* quante al giorno (impostate dall'utente, 1..3) e fascia oraria */
      var perDay = Math.max(1, Math.min(parseInt(perGiorno, 10) || 1, 3));
      var minInizio = minutiDa(oraInizio, 8 * 60);          /* default 08:00 */
      var minFine   = minutiDa(oraFine, 21 * 60);           /* default 21:00 */
      if (minFine <= minInizio) { minFine = minInizio + 60; }

      /* iOS accetta al massimo ~64 notifiche in coda: bilancio giorni × quantità */
      var giorni = GIORNI_DA_PROGRAMMARE;
      if (giorni * perDay > 60) { giorni = Math.floor(60 / perDay); }
      if (giorni < 1) giorni = 1;

      var nuove = [];
      var oggi = new Date();
      var R = partiRoma(oggi);
      var idx = 0;

      for (var g = 0; g < giorni; g++) {
        for (var k = 0; k < perDay; k++) {
          /* distribuisco gli orari nella fascia: k-esimo slot */
          var minuto = Math.round(minInizio + (minFine - minInizio) * ((k + 0.5) / perDay));
          var h = Math.floor(minuto / 60), m = minuto % 60;

          var quando = dataRoma(R.y, R.mo, R.d + g, h, m);
          if (quando.getTime() < Date.now() + 60000) continue;   /* orario già passato */

          var delGiorno = (contenuti && contenuti.giorni && contenuti.giorni[g] && contenuti.giorni[g].length) ? contenuti.giorni[g] : null;
          var f = delGiorno ? delGiorno[k % delGiorno.length] : frasi[idx % frasi.length]; idx++;
          var testo = (f && (f.testo || f.q)) || "";
          var autore = (f && (f.autore || f.a)) || "";
          if (!testo) continue;

          nuove.push({
            id: 1000 + g * 10 + k,          /* id univoco e stabile per giorno+slot */
            title: "MentalClass",
            body: autore ? (testo + " — " + autore) : testo,
            schedule: { at: quando, allowWhileIdle: true },
            channelId: CANALE,
            smallIcon: "ic_stat_icon",
            extra: { tipo: "frase" }
          });
        }
      }

      if (!nuove.length) return;
      try { await p.schedule({ notifications: nuove }); } catch (e) {}
    },

    /* NUOVO: programma frasi, pensiero, parola e oroscopo.
       - giorni: [ [ {tipo, title, body}, ... ], ... ]  (indice 0 = oggi)
       - orari diversi ogni giorno, sparsi a caso dentro la fascia
         (ma stabili: riaprendo l'app lo stesso giorno non cambiano)
       - almeno 40 minuti tra una notifica e l'altra quando la fascia lo permette
       - iOS tiene circa 64 notifiche in coda: ne uso al massimo 48 per
         queste, il resto resta per riepilogo e novità */
    /* Calcola gli orari di ogni contenuto (stessi per notifiche e widget):
       spalmati su tutta la fascia scelta, con un piccolo scarto stabile nel
       giorno. Restituisce anche quelli già passati di oggi. */
    calcolaProgramma: function (giorni, oraInizio, oraFine) {
      giorni = giorni || [];
      var minInizio = minutiDa(oraInizio, 8 * 60);
      var minFine   = minutiDa(oraFine, 21 * 60);
      if (minFine <= minInizio) { minFine = minInizio + 60; }
      var R = partiRoma(new Date()), out = [];
      function rnd(seme) { var t = (seme + 0x6D2B79F5) >>> 0; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }
      for (var g = 0; g < giorni.length && g < 14; g++) {
        var voci = (giorni[g] || []).filter(function (v) { return v && v.body; });
        if (!voci.length) continue;
        var giornoId = (R.y * 10000) + ((R.mo + 1) * 100) + R.d + g;
        /* DISTRIBUZIONE UNIFORME: la fascia si divide in tanti spazi uguali
           quante sono le notifiche del giorno, e ogni notifica cade al centro
           del suo spazio (con uno scarto di pochi minuti, stabile nel giorno).
           Es. 08-21 con 5 notifiche: circa 09:18, 11:54, 14:30, 17:06, 19:42.
           Es. 07-12 con 3 notifiche: circa 07:50, 09:30, 11:10. */
        var n = voci.length, orari = [], durata = minFine - minInizio;
        var spazio = durata / n;
        var scarto = Math.min(10, spazio / 6);
        for (var k = 0; k < n; k++) {
          var base = minInizio + spazio * (k + 0.5);
          var t = Math.round(base + (rnd(giornoId * 31 + k * 7) * 2 - 1) * scarto);
          orari.push(Math.max(minInizio, Math.min(minFine, t)));
        }
        /* l'ordine dei contenuti cambia ogni giorno (l'oroscopo esce per primo) */
        var ordine = voci.map(function (v, i) { return { v: v, r: v.tipo === 'oroscopo' ? -1 : rnd(giornoId * 17 + i * 13) }; })
          .sort(function (x, y) { return x.r - y.r; }).map(function (x) { return x.v; });
        for (var j = 0; j < n; j++) {
          var h = Math.floor(orari[j] / 60), m = orari[j] % 60;
          out.push({ quando: dataRoma(R.y, R.mo, R.d + g, h, m), v: ordine[j], g: g, j: j });
        }
      }
      return out;
    },

    riprogrammaGiorni: async function (giorni, oraInizio, oraFine) {
      var p = plugin();
      if (!p || !eApp()) return;
      /* PRIMA preparo tutto, POI tocco la coda delle notifiche.
         Prima si cancellava subito e si riprogrammava dopo: se l'app veniva
         chiusa in quell'attimo (es. aperta da una notifica e richiusa),
         iPhone la sospendeva a metà e per il resto della giornata non
         arrivava più nulla: per questo arrivavano solo le prime. */
      var BUDGET = 48, nuove = [];
      var programma = MCN.calcolaProgramma(giorni, oraInizio, oraFine);
      for (var i = 0; i < programma.length && nuove.length < BUDGET; i++) {
        var it = programma[i], v = it.v;
        if (it.quando.getTime() < Date.now() + 60000) continue;
        nuove.push({
          id: 1000 + it.g * 10 + it.j,
          title: (typeof v.title === "string") ? v.title : "MentalClass",
          body: v.body,
          schedule: { at: it.quando, allowWhileIdle: true },
          channelId: CANALE,
          smallIcon: "ic_stat_icon",
          /* testo e giorno viaggiano con la notifica: al tocco l'app apre
             proprio quel contenuto (vedi mcApriDaNotifica in index.html) */
          extra: { tipo: v.tipo || "frase", testo: v.testo || v.body, giorno: it.g }
        });
      }
      /* stessa programmazione di prima? non tocco niente */
      var firma = nuove.map(function (n) { return n.id + '@' + n.schedule.at.getTime() + ':' + String(n.body).length; }).join('|');
      var vecchia = null; try { vecchia = localStorage.getItem('mc_notif_firma'); } catch (e) {}
      var nuoviId = {}; nuove.forEach(function (n) { nuoviId[String(n.id)] = 1; });
      if (firma && firma === vecchia) {
        try {
          var giaInCoda = await p.getPending();
          var presenti = (giaInCoda && giaInCoda.notifications || []).filter(function (x) { return nuoviId[String(x.id)]; }).length;
          if (presenti >= nuove.length) return;   /* sono già tutte in coda */
        } catch (e) {}
      }
      /* 1) programmo le nuove: con lo stesso numero sostituiscono le vecchie */
      if (nuove.length) { try { await p.schedule({ notifications: nuove }); } catch (e) {} }
      try { localStorage.setItem('mc_notif_firma', firma); } catch (e) {}
      /* 2) solo dopo tolgo quelle rimaste in più (giorni/orari non più validi) */
      try {
        var inCoda = await p.getPending();
        var vecchie = (inCoda && inCoda.notifications || []).filter(function (x) {
          var n = parseInt(x.id, 10);
          return n >= 1000 && n < 2000 && !nuoviId[String(n)];
        }).map(function (x) { return { id: parseInt(x.id, 10) }; });
        if (vecchie.length) await p.cancel({ notifications: vecchie });
      } catch (e) {}
    },

    /* Spegne tutte le notifiche (se l'utente le disattiva) */
    spegni: async function () {
      var p = plugin();
      if (!p) return;
      try {
        var inCoda = await p.getPending();
        if (inCoda && inCoda.notifications && inCoda.notifications.length) {
          await p.cancel({ notifications: inCoda.notifications });
        }
      } catch (e) {}
    },

    /* Novità programmate: contenuti (rivista/audio/percorso) con data di uscita
       futura. Notifica alle 09:00 del giorno di uscita. Max 8. */
    programmaNovita: async function (items) {
      var p = plugin();
      if (!p || !eApp()) return;
      var validi = (items || [])
        .filter(function (x) { return x && x.data_uscita; })
        .map(function (x) {
          return { x: x, when: dataRomaDaStringa(x.data_uscita, 9, 0) };
        })
        .filter(function (o) { return o.when.getTime() > Date.now() + 60000; })
        .sort(function (a, b) { return a.when - b.when; })
        .slice(0, 8);
      var nuove = validi.map(function (o, i) {
        var t = o.x.tipo === 'rivista' ? 'Nuovo numero del Magazine'
              : o.x.tipo === 'percorso' ? 'Nuovo percorso audio'
              : 'Nuovo audio';
        return {
          id: 4000 + i,
          title: t,
          body: '"' + (o.x.titolo || '') + '" è disponibile da oggi. Aprilo ora.',
          schedule: { at: o.when, allowWhileIdle: true },
          channelId: CANALE,
          smallIcon: 'ic_stat_icon',
          extra: { tipo: 'novita', di: o.x.tipo || 'audio', titolo: o.x.titolo || '' }
        };
      });
      if (nuove.length) { try { await p.schedule({ notifications: nuove }); } catch (e) {} }
    },

    /* Creator Ecosystem · passo 3: avvisi dei professionisti seguiti.
       Contenuti (audio/percorso) con data di uscita futura di chi l'utente segue.
       Notifica alle 09:30 del giorno di uscita. Max 8. Numeri 5000-5999. */
    programmaSeguiti: async function (items) {
      var p = plugin();
      if (!p || !eApp()) return;
      var validi = (items || [])
        .filter(function (x) { return x && x.data_uscita; })
        .map(function (x) { return { x: x, when: dataRomaDaStringa(x.data_uscita, 9, 30) }; })
        .filter(function (o) { return o.when.getTime() > Date.now() + 60000; })
        .sort(function (a, b) { return a.when - b.when; })
        .slice(0, 8);
      var nuoviId = {};
      var nuove = validi.map(function (o, i) {
        nuoviId[String(5000 + i)] = true;
        return {
          id: 5000 + i,
          title: 'Nuovo da ' + (o.x.autore || 'un autore che segui'),
          body: '"' + (o.x.titolo || '') + '" è disponibile da oggi. ' + (o.x.tipo === 'percorso' ? 'Inizia il percorso.' : 'Ascoltalo ora.'),
          schedule: { at: o.when, allowWhileIdle: true },
          channelId: CANALE,
          smallIcon: 'ic_stat_icon',
          extra: { tipo: 'novita', di: o.x.tipo || 'audio', titolo: o.x.titolo || '' }
        };
      });
      if (nuove.length) { try { await p.schedule({ notifications: nuove }); } catch (e) {} }
      /* tolgo gli avvisi rimasti di autori non più seguiti o contenuti spostati */
      try {
        var inCoda = await p.getPending();
        var vecchie = (inCoda && inCoda.notifications || []).filter(function (x) {
          var n = parseInt(x.id, 10);
          return n >= 5000 && n < 6000 && !nuoviId[String(n)];
        }).map(function (x) { return { id: parseInt(x.id, 10) }; });
        if (vecchie.length) await p.cancel({ notifications: vecchie });
      } catch (e) {}
    },

    /* Promemoria sfide: 1 giorno prima della chiusura iscrizioni, alle 10:00.
       Programma al massimo le 5 sfide con chiusura futura più vicina. */
    programmaSfide: async function (sfide) {
      var p = plugin();
      if (!p || !eApp()) return;
      var validi = (sfide || [])
        .filter(function (sf) { return sf && sf.data_chiusura; })
        .map(function (sf) {
          var ch = dataRomaDaStringa(sf.data_chiusura, 10, 0);
          var when = new Date(ch.getTime() - 24 * 60 * 60 * 1000); /* 1 giorno prima */
          return { sf: sf, when: when };
        })
        .filter(function (x) { return x.when.getTime() > Date.now() + 60000; })
        .sort(function (a, b) { return a.when - b.when; })
        .slice(0, 5);
      var nuove = validi.map(function (x, i) {
        return {
          id: 3000 + i,
          title: 'Ultimo giorno per iscriverti',
          body: '"' + (x.sf.titolo || 'Una sfida') + '": le iscrizioni chiudono domani. Entra ora.',
          schedule: { at: x.when, allowWhileIdle: true },
          channelId: CANALE,
          smallIcon: 'ic_stat_icon',
          extra: { tipo: 'sfida' }
        };
      });
      if (nuove.length) { try { await p.schedule({ notifications: nuove }); } catch (e) {} }
    },

    /* Riepilogo settimanale: una notifica la domenica sera (prossime 4 domeniche). */
    programmaRiepilogo: async function () {
      var p = plugin();
      if (!p || !eApp()) return;
      var nuove = [];
      var oggi = new Date();
      var count = 0;
      for (var g = 0; g < 30 && count < 4; g++) {
        var R2 = partiRoma(oggi);
        if (new Date(Date.UTC(R2.y, R2.mo, R2.d + g)).getUTCDay() !== 0) continue;   /* 0 = domenica */
        var d = dataRoma(R2.y, R2.mo, R2.d + g, 19, 0);
        if (d.getTime() < Date.now() + 60000) continue;
        nuove.push({
          id: 2000 + count,
          title: 'MentalClass',
          body: 'La tua settimana è pronta: guarda quanto hai allenato la mente. 💪',
          schedule: { at: d, allowWhileIdle: true },
          channelId: CANALE,
          smallIcon: 'ic_stat_icon',
          extra: { tipo: 'riepilogo' }
        });
        count++;
      }
      if (nuove.length) { try { await p.schedule({ notifications: nuove }); } catch (e) {} }
    },

    /* Notifica di PROVA: la manda tra ~8 secondi, per verificare subito che
       permesso e consegna funzionino. Restituisce un messaggio da mostrare. */
    provaSubito: async function () {
      var p = plugin();
      if (!p || !eApp()) return { ok:false, msg:'Le notifiche funzionano solo nell\'app installata.' };
      try {
        var ok = await MCN.chiediPermesso();
        if (!ok) return { ok:false, msg:'Permesso notifiche negato. Vai su Impostazioni iPhone → MentalClass → Notifiche e attivale.' };
        var quando = new Date(Date.now() + 8000);
        await p.schedule({ notifications: [{
          id: 999,
          title: 'MentalClass',
          body: 'Se leggi questo, le notifiche funzionano. Blocca il telefono per vederle arrivare.',
          schedule: { at: quando, allowWhileIdle: true },
          channelId: CANALE,
          extra: { tipo:'prova' }
        }]});
        return { ok:true, msg:'Notifica di prova inviata. Blocca lo schermo: arriva tra qualche secondo.' };
      } catch (e) {
        return { ok:false, msg:'Errore: ' + (e && e.message ? e.message : 'imprevisto') };
      }
    }
  };

  window.MCN = MCN;
})();
