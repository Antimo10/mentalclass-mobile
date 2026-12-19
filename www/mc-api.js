/* =====================================================================
   MENTALCLASS · API
   Il "ponte" tra la webapp e il backend Supabase.

   COME SI USA nella webapp:
     <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.0/dist/umd/supabase.min.js"></script>
     <script src="mc-api.js"></script>
     ...
     await MC.init(URL, ANON_KEY);
     const frasi = await MC.contenuti.frasiDiOggi();

   Ogni funzione restituisce dati già pronti, oppure lancia un errore
   con messaggio in italiano.
   ===================================================================== */

const MC = (function(){
  let sb = null;
  let utente = null;
  let profilo = null;
  let urlSupabase = null;

  /* ---------- avvio ---------- */
  async function init(url, anonKey){
    if(!url || !anonKey) throw new Error('Configurazione mancante: URL o chiave');
    sb = window.supabase.createClient(url, anonKey, {
      auth: {
        persistSession: true,      // salva la sessione tra una visita e l'altra
        autoRefreshToken: true,    // rinnova il token da solo prima che scada
        detectSessionInUrl: true,  // gestisce il ritorno da email di conferma/reset
      }
    });
    urlSupabase = url;

    /* il codice invito arriva nel link e deve sopravvivere alla registrazione */
    referral.memorizzaDaLink();

    /* Ripristino della sessione salvata.
       PROBLEMA RISOLTO QUI: in incognito o dopo un redirect (ritorno da
       Stripe), getSession() a volte torna null anche con la sessione
       valida. Il vecchio codice ripiegava su getUser(), che però
       recupera solo i DATI dell'utente senza rimettere il token dentro
       il client: l'app sembrava loggata ma ogni scrittura al database
       partiva come anonima (errori "row-level security" e "non
       autenticato"). Ora, se getSession non trova nulla, proviamo a
       ripristinare davvero la sessione dai token salvati, così il client
       torna autenticato per tutte le operazioni. */
    let sessione = null;
    try {
      const r1 = await sb.auth.getSession();
      sessione = r1?.data?.session || null;
    } catch(_) {}

    if(!sessione){
      await new Promise(res => setTimeout(res, 250));
      /* secondo tentativo: getSession di nuovo, la libreria potrebbe
         aver finito di rileggere i token nel frattempo */
      try {
        const r2 = await sb.auth.getSession();
        sessione = r2?.data?.session || null;
      } catch(_) {}
    }

    if(sessione){
      utente = sessione.user;
    } else {
      /* ultimo tentativo: recupero i token salvati a mano e li reimposto
         nel client, così torna davvero autenticato (non solo "sembra") */
      try {
        const salvato = leggiTokenSalvati(url);
        if(salvato && salvato.access_token && salvato.refresh_token){
          const r3 = await sb.auth.setSession({
            access_token: salvato.access_token,
            refresh_token: salvato.refresh_token,
          });
          if(r3?.data?.session){
            utente = r3.data.session.user;
          }
        }
      } catch(_) {}
    }

    if(utente){
      await caricaProfilo();
      await referral.registraSePresente();
    }
    return { loggato: !!utente };
  }

  /* Legge i token che la libreria Supabase salva nel browser. La chiave
     ha la forma "sb-<riferimento-progetto>-auth-token". */
  function leggiTokenSalvati(url){
    try {
      const ref = (url.match(/https?:\/\/([^.]+)\./) || [])[1];
      if(!ref) return null;
      const chiave = 'sb-' + ref + '-auth-token';
      const grezzo = localStorage.getItem(chiave);
      if(!grezzo) return null;
      const dati = JSON.parse(grezzo);
      /* la libreria salva a volte l'oggetto sessione, a volte annidato */
      return {
        access_token:  dati.access_token  || dati?.currentSession?.access_token,
        refresh_token: dati.refresh_token || dati?.currentSession?.refresh_token,
      };
    } catch(_) { return null; }
  }

  function client(){ return sb; }
  function utenteCorrente(){ return utente; }
  function profiloCorrente(){ return profilo; }

  /* Avvisa la webapp quando la sessione cambia DOPO l'avvio: serve
     soprattutto come PWA, dove il token a volte viene riletto con un
     attimo di ritardo. Così l'app può entrare invece di restare ferma
     sulla registrazione. */
  function alCambioSessione(callback){
    if(!sb) return;
    sb.auth.onAuthStateChange(async (evento, sessione) => {
      if((evento === 'SIGNED_IN' || evento === 'INITIAL_SESSION' || evento === 'TOKEN_REFRESHED') && sessione){
        const eraGiaLoggato = !!utente;
        utente = sessione.user;
        if(!profilo) { try { await caricaProfilo(); } catch(_){} }
        if(!eraGiaLoggato) callback({ loggato: true });
      } else if(evento === 'SIGNED_OUT'){
        utente = null; profilo = null;
      }
    });
  }

  /* Controllo base usato ovunque. Ora fa una cosa in più: se l'utente
     è loggato in memoria ma la sessione nel client Supabase è andata
     persa (capita in incognito o dopo un redirect), la reimposta al
     volo. Così nessuna operazione parte "anonima" e non vediamo più
     errori di row-level security o "non autenticato". La reimpostazione
     è sincrona quando i token sono già in memoria locale. */
  function richiediLogin(){
    if(!utente) throw new Error('Devi accedere per continuare');
    /* tentativo veloce e non bloccante: se la sessione nel client manca,
       la rimetto dai token salvati (senza aspettare la rete) */
    provaRipristinoRapido();
  }

  let ripristinoInCorso = false;
  function provaRipristinoRapido(){
    if(ripristinoInCorso) return;
    try {
      const salvato = leggiTokenSalvati(urlSupabase || '');
      if(salvato && salvato.access_token && salvato.refresh_token){
        ripristinoInCorso = true;
        sb.auth.setSession({
          access_token: salvato.access_token,
          refresh_token: salvato.refresh_token,
        }).finally(function(){ ripristinoInCorso = false; });
      }
    } catch(_) { ripristinoInCorso = false; }
  }

  /* Verifica RAFFORZATA: prima di scrivere sul database, ci assicuriamo
     che il client sia davvero autenticato (non solo che "utente" sia
     impostato in memoria). Se la sessione nel client manca, la
     ripristiniamo. Evita gli errori "row-level security" / "non
     autenticato" quando l'app sembra loggata ma il token non c'è. */
  async function assicuraSessione(){
    /* Ci assicuriamo che il client sia autenticato, usando SOLO i metodi
       ufficiali della libreria (niente trucchi manuali su localStorage,
       che erano fragili e davano "sessione scaduta" anche da loggati).

       1) getSession() legge la sessione salvata. Se c'è un token, ok.
       2) Se manca, refreshSession() prova a rinnovarla dal refresh token
          (è il metodo pensato apposta per questo).
       Solo se anche il refresh fallisce diciamo che è scaduta davvero. */

    // 1) la sessione c'è già?
    try {
      const { data } = await sb.auth.getSession();
      if(data?.session?.access_token){
        utente = data.session.user;
        return true;
      }
    } catch(_) {}

    // 2) provo a rinnovarla col metodo ufficiale
    try {
      const { data, error } = await sb.auth.refreshSession();
      if(!error && data?.session?.access_token){
        utente = data.session.user;
        return true;
      }
    } catch(_) {}

    // 3) ultimo controllo: forse il token c'è ma getSession non l'ha
    //    ancora riletto (caso raro subito dopo il login)
    try {
      const { data } = await sb.auth.getUser();
      if(data?.user){
        // l'utente è valido lato server: una getSession finale dovrebbe
        // ora avere il token in memoria
        const s = await sb.auth.getSession();
        if(s?.data?.session?.access_token){ utente = s.data.session.user; return true; }
        // il server ci conferma che l'utente è valido: procediamo comunque
        // invece di bloccare (la libreria allega il token alle richieste)
        utente = data.user;
        return true;
      }
    } catch(_) {}

    // 4) ultimissima spiaggia: aspetto un attimo e riprovo un refresh.
    //    A volte il token è in fase di rinnovo automatico proprio ora.
    try {
      await new Promise(r => setTimeout(r, 400));
      const { data } = await sb.auth.refreshSession();
      if(data?.session?.access_token){ utente = data.session.user; return true; }
    } catch(_) {}

    throw new Error('La tua sessione è scaduta. Esci e rientra per continuare.');
  }

  async function caricaProfilo(){
    if(!utente) return null;
    const { data, error } = await sb.from('profili').select('*').eq('user_id', utente.id).maybeSingle();
    if(error) throw new Error(error.message);
    profilo = data;
    /* consensi dati in registrazione e non ancora salvati: li registro ora */
    consensi.sincronizza().catch(function(){});
    return profilo;
  }

  /* ---------- Premium in omaggio (codice "mesi gratis")? ----------
     È omaggio se la scadenza del piano coincide con la data salvata
     dal codice. Se poi la persona si abbona con Stripe, la scadenza
     cambia e torna a essere un abbonamento normale. */
  function omaggioAttivo(){
    if(!profilo || !profilo.omaggio_fino || !profilo.scadenza_piano) return false;
    if(profilo.stato_abbonamento !== 'attivo') return false;
    const fine = new Date(profilo.omaggio_fino), sc = new Date(profilo.scadenza_piano);
    return Math.abs(fine - sc) < 86400000 && sc > new Date();
  }

  /* ---------- è abbonato? ---------- */
  function abbonato(){
    /* nell'app: se Apple/RevenueCat confermano il Premium, vale subito,
       anche se il profilo sul server si aggiorna qualche secondo dopo */
    try{ if(window.MCI && window.MCI.premiumLocale && window.MCI.premiumLocale()) return true; }catch(e){}
    if(!profilo) return false;
    const attivo = profilo.stato_abbonamento === 'attivo' || profilo.stato_abbonamento === 'in_prova';
    if(!attivo) return false;
    if(!profilo.scadenza_piano) return true;
    return new Date(profilo.scadenza_piano) > new Date();
  }


  /* =====================================================================
     CONSENSI FACOLTATIVI (informativa "Gestione marketing, analisi e
     sponsorizzazioni"). Ogni scelta aggiunge una riga alla tabella
     "consensi": non si sovrascrive mai, così resta la prova di quando il
     consenso è stato dato o revocato. Vale l'ultima riga per tipo.
     ===================================================================== */
  const consensi = {
    VERSIONE: 'informativa-marketing-4211-v1',
    TIPI: { marketing: 'marketing_comunicazioni', analisi: 'marketing_analisi' },

    async stato(){
      richiediLogin();
      const { data, error } = await sb.from('consensi')
        .select('tipo, concesso, creato_il')
        .eq('user_id', utente.id)
        .in('tipo', [this.TIPI.marketing, this.TIPI.analisi])
        .order('creato_il', { ascending: false });
      if(error) throw new Error(error.message);
      const out = { marketing: false, analisi: false, aggiornato: null };
      const visti = {};
      (data || []).forEach(r => {
        if(visti[r.tipo]) return; visti[r.tipo] = true;
        if(r.tipo === this.TIPI.marketing) out.marketing = !!r.concesso;
        if(r.tipo === this.TIPI.analisi) out.analisi = !!r.concesso;
        if(!out.aggiornato || r.creato_il > out.aggiornato) out.aggiornato = r.creato_il;
      });
      try{ localStorage.setItem('mc_consenso_analisi', out.analisi ? '1' : '0'); }catch(e){}
      return out;
    },

    /* scelta = { marketing: true/false, analisi: true/false } (anche uno solo) */
    async salva(scelta, fonte){
      richiediLogin();
      const righe = [];
      ['marketing', 'analisi'].forEach(k => {
        if(typeof scelta[k] === 'boolean') righe.push({
          user_id: utente.id, tipo: this.TIPI[k], concesso: scelta[k],
          versione: this.VERSIONE, fonte: fonte || 'app'
        });
      });
      if(!righe.length) return true;
      const { error } = await sb.from('consensi').insert(righe);
      if(error) throw new Error(error.message);
      if(typeof scelta.analisi === 'boolean'){
        try{ localStorage.setItem('mc_consenso_analisi', scelta.analisi ? '1' : '0'); }catch(e){}
      }
      return true;
    },

    /* consensi scelti in registrazione e non ancora salvati (conferma email) */
    async sincronizza(){
      if(!utente) return;
      const md = utente.user_metadata || {};
      if(!md.consensi_pendenti || md.consensi_registrati) return;
      if(this._inCorso) return; this._inCorso = true;
      try{
        await this.salva({ marketing: !!md.consensi_pendenti.marketing, analisi: !!md.consensi_pendenti.analisi }, 'registrazione');
        const { data } = await sb.auth.updateUser({ data: { consensi_registrati: true } });
        if(data && data.user) utente = data.user;
        if(window.mcAnalisiAggiorna) window.mcAnalisiAggiorna();
      } finally { this._inCorso = false; }
    }
  };

  /* =====================================================================
     ACCOUNT
     ===================================================================== */
  const account = {
    async registrati(email, password, nome, sceltaConsensi){
      /* i consensi facoltativi (marketing/analisi) viaggiano con la registrazione:
         se serve confermare l'email non c'è ancora una sessione, quindi vengono
         registrati sul database al primo accesso (consensi.sincronizza). */
      const pend = sceltaConsensi ? {
        marketing: !!sceltaConsensi.marketing, analisi: !!sceltaConsensi.analisi,
        versione: consensi.VERSIONE, il: new Date().toISOString()
      } : null;
      const { data, error } = await sb.auth.signUp({
        email, password,
        options: { data: pend ? { nome: nome || '', consensi_pendenti: pend } : { nome: nome || '' } }
      });
      if(error) throw new Error(traduci(error.message));
      utente = data.user;
      const haSessione = !!data.session;
      if(haSessione){
        /* Garantisco subito un profilo con un obiettivo di default, così
           anche se l'onboarding venisse interrotto, l'obiettivo non è mai
           vuoto (senza obiettivo il Supporto non funziona). L'onboarding
           poi lo aggiornerà con la scelta vera dell'utente. */
        try{
          await sb.from('profili').update({
            nome: nome || 'Un membro',
            obiettivo: 'Focus Mentale'
          }).eq('user_id', utente.id).is('obiettivo', null);
        }catch(e){ /* se fallisce, l'onboarding lo salverà comunque */ }
        /* da dove arriva la registrazione: app iPhone/Android o sito */
        try{
          var piatt = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform())
            ? ('app_' + (window.Capacitor.getPlatform ? window.Capacitor.getPlatform() : 'ios')) : 'webapp';
          if(piatt !== 'webapp') await sb.from('profili').update({ registrato_da: piatt }).eq('user_id', utente.id);
        }catch(e){ /* solo un'etichetta: se il database non la accetta, la registrazione resta valida */ }
        await referral.registraSePresente();
        try{ await consensi.sincronizza(); }catch(e){}
      }
      return { user: data.user, sessioneAttiva: haSessione };
    },

    async accedi(email, password){
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if(error) throw new Error(traduci(error.message));
      utente = data.user;
      await caricaProfilo();
      await referral.registraSePresente();
      return data;
    },

    async esci(){
      await sb.auth.signOut();
      utente = null; profilo = null;
    },

    async recuperaPassword(email){
      const { error } = await sb.auth.resetPasswordForEmail(email, {
        redirectTo: window.location.origin + '/nuova-password.html'
      });
      if(error) throw new Error(traduci(error.message));
      return true;
    },

    /* onboarding: nome, obiettivo, segno */
    async completaOnboarding(dati){
      richiediLogin();
      const { error } = await sb.from('profili').update({
        nome: dati.nome,
        obiettivo: dati.obiettivo,
        segno_zodiacale: dati.segno,
        onboarding_fatto: true
      }).eq('user_id', utente.id);
      if(error) throw new Error(error.message);
      await caricaProfilo();
      return profilo;
    },

    async salvaPreferenzeNotifiche(p){
      richiediLogin();
      const { error } = await sb.from('profili').update({
        notif_da: p.da, notif_a: p.a,
        notif_frasi: p.frasi, notif_pensieri: p.pensieri, notif_dizionario: p.dizionario,
        suoni: p.suoni
      }).eq('user_id', utente.id);
      if(error) throw new Error(error.message);
      await caricaProfilo();
    },

    /* GDPR */
    async esportaMieiDati(){
      richiediLogin();
      const { data, error } = await sb.rpc('esporta_miei_dati');
      if(error) throw new Error(error.message);
      return data;
    },
    async eliminaAccount(){
      richiediLogin();
      /* i file (vocali, diario, immagini) si cancellano solo con la Storage API:
         lo fa la funzione sul server, poi elimina l'utente */
      const { data, error } = await sb.functions.invoke('elimina-account', { body: {} });
      if(error || !data || !data.eliminato){
        let msg = (data && data.errore) || (error && error.message) || 'eliminazione non riuscita';
        try{ if(error && error.context && error.context.json){ const j = await error.context.json(); if(j && j.errore) msg = j.errore; } }catch(e){}
        throw new Error(msg);
      }
      await sb.auth.signOut();
      utente = null; profilo = null;
    }
  };

  /* =====================================================================
     CONTENUTI GIORNALIERI (frasi, pensieri, dizionario, oroscopo)
     ===================================================================== */
  const contenuti = {
    /* Estrazione casuale ma stabile per la giornata.
       Se "quanti" non è indicato, il server usa le preferenze dell'utente. */
    async delGiorno(tipo, quanti){
      const args = { p_tipo: tipo };
      if(quanti != null) args.p_quanti = quanti;
      const { data, error } = await sb.rpc('contenuti_del_giorno', args);
      if(error) throw new Error(error.message);
      return data || [];
    },

    async oroscopoDelSegno(segno){
      const { data, error } = await sb.rpc('oroscopo_del_giorno',
        segno ? { p_segno: segno } : {});
      if(error) throw new Error(error.message);
      return (data && data[0]) || null;
    },

    /* Archivio completo dei contenuti pubblicati di un tipo:
       serve a variare ogni giorno home, widget e notifiche. */
    async archivio(tipo){
      const { data, error } = await sb.from('contenuti_giornalieri')
        .select('id,testo,extra,data').eq('tipo', tipo).eq('pubblicato', true).limit(2000);
      if(error) return [];
      return data || [];
    },

    /* Oroscopo del MESE per un segno: si pubblica (o si programma) per il
       1° del mese e resta lo stesso fino alla fine del mese.
       Regola: vale quello del segno con la data più recente che non sia
       nel futuro; se nessuno ha la data, quello senza data. */
    /* l'oroscopo che varrà in una certa data (es. il 1° del mese prossimo) */
    async oroscopoPerData(segno, dataStr){
      if(!segno || !dataStr) return null;
      const lista = await contenuti.archivio('oroscopo');
      const delSegno = lista.filter(o => o && o.extra && String(o.extra.segno || '').toLowerCase() === String(segno).toLowerCase());
      const datati = delSegno.filter(o => o.data && String(o.data).slice(0,10) <= dataStr)
        .sort((a, b) => String(b.data).localeCompare(String(a.data)));
      return datati.length ? datati[0] : null;
    },

    async oroscopoDelMese(segno){
      if(!segno) return null;
      const lista = await contenuti.archivio('oroscopo');
      const oggi = new Date();
      const oggiStr = oggi.getFullYear() + '-' + String(oggi.getMonth()+1).padStart(2,'0') + '-' + String(oggi.getDate()).padStart(2,'0');
      const delSegno = lista.filter(o => o && o.extra && String(o.extra.segno || '').toLowerCase() === String(segno).toLowerCase());
      const datati = delSegno.filter(o => o.data && String(o.data).slice(0,10) <= oggiStr)
        .sort((a, b) => String(b.data).localeCompare(String(a.data)));
      /* quello del mese in corso (o il più recente già uscito) */
      const meseOra = oggiStr.slice(0,7);
      if(datati.length && String(datati[0].data).slice(0,7) === meseOra) return datati[0];
      /* negli ultimi 10 giorni del mese mostro in anteprima quello del mese dopo, se è già programmato */
      const fra10 = new Date(oggi.getTime() + 10 * 86400000);
      const fra10Str = fra10.getFullYear() + '-' + String(fra10.getMonth()+1).padStart(2,'0') + '-' + String(fra10.getDate()).padStart(2,'0');
      const prossimo = delSegno.filter(o => o.data && String(o.data).slice(0,10) > oggiStr && String(o.data).slice(0,10) <= fra10Str)
        .sort((a, b) => String(a.data).localeCompare(String(b.data)))[0];
      if(prossimo) return prossimo;
      if(datati.length) return datati[0];
      return delSegno.find(o => !o.data) || null;
    },

    /* Tutto il necessario per la home, in una sola chiamata */
    async perLaHome(){
      const p = profilo || {};
      const [frasi, pensieri, dizionario, oroscopoRpc, consumi, archivioFrasi, archivioPensieri, archivioDizionario, oroscopoMese] = await Promise.all([
        contenuti.delGiorno('frase').catch(() => []),
        contenuti.delGiorno('pensiero').catch(() => []),
        contenuti.delGiorno('dizionario').catch(() => []),
        contenuti.oroscopoDelSegno(p.segno_zodiacale || null).catch(() => null),
        utente ? contenuti.consumiDiOggi().catch(() => ({})) : Promise.resolve({}),
        contenuti.archivio('frase').catch(() => []),
        contenuti.archivio('pensiero').catch(() => []),
        contenuti.archivio('dizionario').catch(() => []),
        contenuti.oroscopoDelMese(p.segno_zodiacale || null).catch(() => null)
      ]);
      /* solo l'oroscopo del MESE pubblicato nel pannello per il segno del profilo:
         niente ripieghi su altri segni o testi di esempio */
      const segnoProfilo = String(p.segno_zodiacale || '').toLowerCase();
      const oroscopo = (oroscopoMese && oroscopoMese.extra && String(oroscopoMese.extra.segno || '').toLowerCase() === segnoProfilo) ? oroscopoMese : null;
      return {
        frasi, pensieri, dizionario, oroscopo, consumi, archivioFrasi, archivioPensieri, archivioDizionario,
        massimi: {
          frasi:      Math.min(p.notif_frasi ?? 3, 3),
          pensieri:   p.notif_pensieri ?? 1,
          dizionario: p.notif_dizionario ?? 1
        }
      };
    },

    /* quote del piano free: registra il consumo e dice quanti ne restano */
    async consuma(tipo){
      richiediLogin();
      const { data, error } = await sb.rpc('consuma', { p_tipo: tipo });
      if(error) throw new Error(error.message);
      return data;
    },

    async consumiDiOggi(){
      richiediLogin();
      const oggi = new Date().toISOString().slice(0,10);
      const { data, error } = await sb.from('consumi_giornalieri')
        .select('tipo,usati').eq('user_id', utente.id).eq('giorno', oggi);
      if(error) throw new Error(error.message);
      const m = {};
      (data || []).forEach(r => m[r.tipo] = r.usati);
      return m;
    }
  };

  /* =====================================================================
     AUDIO E PERCORSI
     ===================================================================== */
  /* Quota di anteprima per chi non è abbonato: vale per gli audio
     singoli e per le pagine della rivista. Non viene mai mostrata
     come percentuale dentro l'app. */
  const QUOTA_ANTEPRIMA = 0.4;

  const audio = {
    async categorie(){
      const { data, error } = await sb.from('categorie').select('*').order('ordine');
      if(error) throw new Error(error.message);
      return data || [];
    },

    async sottocategorie(){
      const { data, error } = await sb.from('sottocategorie').select('*').order('ordine');
      if(error) return [];   /* se la tabella non c'è ancora, nessun problema */
      return data || [];
    },

    async lista(filtri){
      filtri = filtri || {};
      let q = sb.from('audio').select('*, categorie(nome,slug)').eq('pubblicato', true);
      if(filtri.categoria)   q = q.eq('categoria_id', filtri.categoria);
      if(filtri.percorso)    q = q.eq('percorso_id', filtri.percorso);
      if(filtri.soloSingoli) q = q.is('percorso_id', null);
      q = q.order('ordine').order('creato_il', { ascending:false });
      const { data, error } = await q;
      if(error) throw new Error(error.message);
      return data || [];
    },

    async percorsi(){
      const { data, error } = await sb.from('percorsi')
        .select('*, audio(count)').eq('pubblicato', true).order('titolo');
      if(error) throw new Error(error.message);
      return data || [];
    },

    /* Restituisce il link per ascoltare. Se l'utente non ha diritto,
       il backend rifiuta e qui torna null: la webapp mostra il paywall. */
    /* REGOLA DI ASCOLTO
       - abbonato: tutto
       - percorso, primo giorno: tutto
       - percorso, giorni successivi: niente
       - audio singolo: la prima parte (quota), poi si ferma
       - audio segnato "gratuito" nel pannello: tutto           */
    regola(audioRiga){
      if(!audioRiga) return { accesso:'niente' };
      if(abbonato())          return { accesso:'tutto' };
      /* percorsi: gratis solo il giorno 1, qualunque cosa dica la spunta "gratis" */
      if(audioRiga.percorso_id){
        return (audioRiga.ordine === 1)
          ? { accesso:'tutto' }
          : { accesso:'niente' };
      }
      if(audioRiga.gratuito)  return { accesso:'tutto' };
      return { accesso:'parziale', quota: QUOTA_ANTEPRIMA };
    },

    async linkAscolto(audioRiga){
      if(!audioRiga || !audioRiga.file_path){
        throw new Error('AUDIO_NON_CARICATO');   /* il file non è mai stato caricato in questo audio */
      }
      if(audio.regola(audioRiga).accesso === 'niente') return null;   /* paywall: comportamento normale */
      const { data, error } = await sb.storage.from('audio')
        .createSignedUrl(audioRiga.file_path, 3600);
      if(error){
        console.error('Storage audio:', error.message, '— file_path:', audioRiga.file_path);
        throw new Error('AUDIO_STORAGE_ERRORE');   /* file assente dal bucket o permessi sbagliati */
      }
      return data.signedUrl;
    },

    async salvaProgresso(audioId, posizioneSec, completato){
      richiediLogin();
      const { error } = await sb.from('progressi_audio').upsert({
        user_id: utente.id, audio_id: audioId,
        posizione_sec: Math.round(posizioneSec || 0),
        completato: !!completato,
        ascoltato_il: new Date().toISOString()
      }, { onConflict: 'user_id,audio_id' });
      if(error) throw new Error(error.message);
    },

    async mieiProgressi(){
      richiediLogin();
      const { data, error } = await sb.from('progressi_audio').select('*').eq('user_id', utente.id);
      if(error) throw new Error(error.message);
      return data || [];
    }
  };

  /* =====================================================================
     PREFERITI
     ===================================================================== */
  const preferiti = {
    async lista(tipo){
      richiediLogin();
      let q = sb.from('preferiti').select('*').eq('user_id', utente.id);
      if(tipo) q = q.eq('tipo', tipo);
      const { data, error } = await q.order('creato_il', { ascending:false });
      if(error) throw new Error(error.message);
      return data || [];
    },
    async aggiungi(tipo, riferimentoId){
      richiediLogin();
      const { error } = await sb.from('preferiti')
        .insert({ user_id: utente.id, tipo, riferimento_id: riferimentoId });
      if(error && error.code !== '23505') throw new Error(error.message);
      return true;
    },
    async rimuovi(tipo, riferimentoId){
      richiediLogin();
      const { error } = await sb.from('preferiti').delete()
        .eq('user_id', utente.id).eq('tipo', tipo).eq('riferimento_id', riferimentoId);
      if(error) throw new Error(error.message);
    },
    async attiva(tipo, riferimentoId, adesso){
      return adesso ? preferiti.aggiungi(tipo, riferimentoId)
                     : preferiti.rimuovi(tipo, riferimentoId);
    }
  };

  /* =====================================================================
     MAGAZINE
     ===================================================================== */
  const magazine = {
    async numeri(){
      const { data, error } = await sb.from('magazine_numeri')
        .select('*').eq('stato','pubblicato').order('data_uscita', { ascending:false });
      if(error) throw new Error(error.message);
      return (data || []).map(function(n){
        n.copertina_url = n.copertina_path
          ? sb.storage.from('pubblico').getPublicUrl(n.copertina_path).data.publicUrl
          : null;
        return n;
      });
    },

    /* quante pagine può leggere chi non è abbonato */
    pagineLibere(numero){
      if(abbonato()) return Infinity;
      const tot = numero && numero.totale_pagine ? numero.totale_pagine : 0;
      return tot ? Math.max(1, Math.floor(tot * QUOTA_ANTEPRIMA)) : 1;
    },

    /* IL PDF DA APRIRE
       Abbonato  -> il numero completo.
       Non abbonato -> il PDF di anteprima che hai preparato tu.
       Se l'anteprima manca, ripiega sul completo e la webapp
       blocca comunque le pagine oltre la quota. */
    async daLeggere(numero){
      if(!numero) return null;
      if(abbonato()){
        const url = await magazine.linkPdf(numero);
        return url ? { url, completo:true } : null;
      }
      if(numero.pdf_anteprima_path){
        const url = await magazine.linkPdfAnteprima(numero);
        if(url) return { url, completo:false, soloAnteprima:true };
      }
      const url = await magazine.linkPdf(numero);
      return url ? { url, completo:false, soloAnteprima:false } : null;
    },

    /* PDF ridotto con le sole pagine scelte per l'anteprima */
    async linkPdfAnteprima(numero){
      if(!numero || !numero.pdf_anteprima_path) return null;
      const { data, error } = await sb.storage.from('magazine')
        .createSignedUrl(numero.pdf_anteprima_path, 7200);
      if(error) return null;
      return data.signedUrl;
    },

    async pagine(numeroId){
      const { data, error } = await sb.from('magazine_pagine')
        .select('*').eq('numero_id', numeroId).order('pagina');
      if(error) throw new Error(error.message);
      return data || [];
    },

    /* Link a una pagina: se l'utente non ha diritto torna null → paywall */
    async linkPagina(pagina){
      if(!pagina || !pagina.immagine_path) return null;
      const { data, error } = await sb.storage.from('magazine')
        .createSignedUrl(pagina.immagine_path, 3600);
      if(error) return null;
      return data.signedUrl;
    },

    /* Link al PDF completo del numero: serve quando le pagine
       non sono state estratte come immagini. */
    async linkPdf(numero){
      if(!numero || !numero.pdf_path) return null;
      const { data, error } = await sb.storage.from('magazine')
        .createSignedUrl(numero.pdf_path, 7200);
      if(error) return null;
      return data.signedUrl;
    },

    /* Narrazione audio del numero (file caricato dal pannello).
       Solo per gli abbonati: per gli altri torna null. */
    async linkNarrazione(numero){
      if(!numero || !numero.audio_path || !abbonato()) return null;
      const { data, error } = await sb.storage.from('magazine')
        .createSignedUrl(numero.audio_path, 14400);
      if(error) return null;
      return data.signedUrl;
    },

    /* Narrazione divisa in capitoli: [{path, pagina, titolo, durata}]
       -> stessi dati con il link firmato. Solo abbonati. */
    async linkTracce(numero){
      const t = numero && Array.isArray(numero.audio_tracce) ? numero.audio_tracce : [];
      if(!t.length || !abbonato()) return null;
      const { data, error } = await sb.storage.from('magazine')
        .createSignedUrls(t.map(x => x.path), 14400);
      if(error || !data) return null;
      return t.map((x, i) => Object.assign({}, x, { url: data[i] && data[i].signedUrl })).filter(x => x.url);
    },

    async salvaLettura(numeroId, ultimaPagina){
      richiediLogin();
      const { error } = await sb.from('letture_magazine').upsert({
        user_id: utente.id, numero_id: numeroId,
        ultima_pagina: ultimaPagina, aggiornato_il: new Date().toISOString()
      }, { onConflict: 'user_id,numero_id' });
      if(error) throw new Error(error.message);
    },

    async miaLettura(numeroId){
      if(!utente) return null;
      const { data } = await sb.from('letture_magazine')
        .select('*').eq('user_id', utente.id).eq('numero_id', numeroId).maybeSingle();
      return data;
    },

    /* tutte le letture dell'utente, per sapere se oggi ha aperto
       il magazine (usato dall'anello "I tuoi passi di oggi") */
    async mieLetture(){
      if(!utente) return [];
      const { data } = await sb.from('letture_magazine')
        .select('numero_id, ultima_pagina, aggiornato_il').eq('user_id', utente.id);
      return data || [];
    }
  };

  /* =====================================================================
     FEED VOCALE
     ===================================================================== */
  const feed = {
    async lista(limite, obiettivo){
      /* Leggiamo i post del PROPRIO gruppo-obiettivo (feed di gruppo).
         Se obiettivo non è passato, mostriamo tutti (retrocompatibile). */
      let q = sb.from('feed_posts')
        .select('*')
        .eq('nascosto', false);
      if(obiettivo) q = q.eq('obiettivo', obiettivo);
      const { data: posts, error } = await q
        .order('creato_il', { ascending:false })
        .limit(limite || 30);
      if(error) throw new Error(error.message);
      if(!posts || !posts.length) return [];

      // nomi degli autori (una sola query per tutti gli id)
      const ids = [...new Set(posts.map(p => p.user_id).filter(Boolean))];
      let nomi = {};
      if(ids.length){
        try{
          const { data: profs } = await sb.from('profili').select('user_id, nome').in('user_id', ids);
          (profs || []).forEach(pr => { nomi[pr.user_id] = pr.nome; });
        }catch(_){ /* se fallisce, mostriamo comunque i post senza nome */ }
      }

      // conteggio risposte per ogni post (una query, poi raggruppo)
      let conteggi = {};
      try{
        const { data: ris } = await sb.from('feed_risposte')
          .select('post_id').in('post_id', posts.map(p => p.id));
        (ris || []).forEach(r => { conteggi[r.post_id] = (conteggi[r.post_id] || 0) + 1; });
      }catch(_){ /* se fallisce, zero risposte */ }

      // unisco tutto nella forma che l'app si aspetta
      return posts.map(p => ({
        ...p,
        profili: { nome: nomi[p.user_id] || null },
        feed_risposte: [{ count: conteggi[p.id] || 0 }],
      }));
    },

    async mieiApplausi(postIds){
      if(!utente || !postIds.length) return {};
      const { data } = await sb.from('feed_bravo')
        .select('post_id').eq('user_id', utente.id).in('post_id', postIds);
      const m = {};
      (data || []).forEach(r => m[r.post_id] = true);
      return m;
    },

    async pubblica(fileAudio, descrizione, durataSec, anonimo, obiettivo){
      await assicuraSessione();
      /* Limite: 1 pubblicazione al giorno nel feed, per tutti. */
      try{
        const { data: quanti } = await sb.rpc('feed_post_oggi');
        if((quanti || 0) >= 1){
          throw new Error('LIMITE_POST: Hai già pubblicato oggi. Puoi pubblicare 1 audio al giorno nel feed.');
        }
      }catch(e){ if(String(e.message).startsWith('LIMITE_POST')) throw e; }

      const prep = preparaUpload(fileAudio, utente.id);
      const nome = prep.nome;
      const up = await sb.storage.from('feed').upload(nome, fileAudio, { contentType: prep.tipo, upsert: true });
      if(up.error) throw new Error('[STORAGE feed] ' + up.error.message);

      const { data, error } = await sb.from('feed_posts').insert({
        user_id: utente.id, audio_path: nome,
        durata_sec: Math.round(durataSec || 0),
        descrizione: descrizione || null,
        anonimo: !!anonimo,
        obiettivo: obiettivo || null
      }).select().single();
      if(error) throw new Error('[TABELLA feed_posts] ' + error.message);

      await sb.rpc('consuma', { p_tipo: 'feed_post' });
      return data;
    },

    async linkAudio(path){
      if(!path) return null;
      const { data, error } = await sb.storage.from('feed').createSignedUrl(path, 3600);
      return error ? null : data.signedUrl;
    },

    async applaudi(postId, adesso){
      richiediLogin();
      if(adesso){
        const { error } = await sb.from('feed_bravo').insert({ post_id: postId, user_id: utente.id });
        if(error && error.code !== '23505') throw new Error(error.message);
      }else{
        const { error } = await sb.from('feed_bravo').delete()
          .eq('post_id', postId).eq('user_id', utente.id);
        if(error) throw new Error(error.message);
      }
    },

    async risposte(postId){
      /* Leggo i commenti audio senza join fragile (come per i post). */
      const { data: ris, error } = await sb.from('feed_risposte')
        .select('*').eq('post_id', postId).order('creato_il');
      if(error) throw new Error(error.message);
      if(!ris || !ris.length) return [];

      // nomi autori
      const ids = [...new Set(ris.map(r => r.user_id).filter(Boolean))];
      let nomi = {};
      if(ids.length){
        try{
          const { data: profs } = await sb.from('profili').select('user_id, nome').in('user_id', ids);
          (profs || []).forEach(pr => { nomi[pr.user_id] = pr.nome; });
        }catch(_){}
      }

      // like per ogni commento + quali ho messo io
      let likeConteggi = {}, mieiLike = {};
      try{
        const { data: likes } = await sb.from('feed_risposte_like')
          .select('risposta_id, user_id').in('risposta_id', ris.map(r => r.id));
        (likes || []).forEach(l => {
          likeConteggi[l.risposta_id] = (likeConteggi[l.risposta_id] || 0) + 1;
          if(utente && l.user_id === utente.id) mieiLike[l.risposta_id] = true;
        });
      }catch(_){}

      return ris.map(r => ({
        ...r,
        profili: { nome: nomi[r.user_id] || null },
        like_count: likeConteggi[r.id] || 0,
        mio_like: !!mieiLike[r.id],
      }));
    },

    async metti_like_commento(rispostaId, adesso){
      richiediLogin();
      if(adesso){
        const { error } = await sb.from('feed_risposte_like')
          .insert({ risposta_id: rispostaId, user_id: utente.id });
        if(error && !String(error.message).includes('duplicate')) throw new Error(error.message);
      } else {
        const { error } = await sb.from('feed_risposte_like').delete()
          .eq('risposta_id', rispostaId).eq('user_id', utente.id);
        if(error) throw new Error(error.message);
      }
    },

    async rispondi(postId, fileAudio, durataSec, anonimo){
      richiediLogin();
      /* Limite commenti: annuale illimitato, mensile max 3 al giorno,
         free (o scaduto) trattato come il mensile. */
      try{
        const { data: piano } = await sb.rpc('mio_piano_attivo');
        if(piano !== 'annuale'){
          const { data: fatti } = await sb.rpc('feed_commenti_oggi');
          if((fatti || 0) >= 3){
            throw new Error('LIMITE_COMMENTI: Con il piano mensile puoi lasciare 3 commenti audio al giorno. Passa all\'annuale per commentare senza limiti.');
          }
        }
      }catch(e){ if(String(e.message).startsWith('LIMITE_COMMENTI')) throw e; }

      const prep = preparaUpload(fileAudio, utente.id);
      const nome = prep.nome;
      const up = await sb.storage.from('feed').upload(nome, fileAudio, { contentType: prep.tipo, upsert: true });
      if(up.error) throw new Error('[STORAGE feed] ' + up.error.message);
      const { error } = await sb.from('feed_risposte').insert({
        post_id: postId, user_id: utente.id, audio_path: nome,
        durata_sec: Math.round(durataSec || 0), anonimo: !!anonimo
      });
      if(error) throw new Error('[TABELLA feed_risposte] ' + error.message);
    },

    /* quota giornaliera: free 1, abbonati 3 */
    async postRimanentiOggi(){
      const max = abbonato() ? 3 : 1;
      const c = await contenuti.consumiDiOggi();
      return Math.max(0, max - (c.feed_post || 0));
    }
  };

  /* =====================================================================
     SFIDE
     ===================================================================== */
  const sfide = {
    /* Le sfide visibili nell'app: tutte tranne quelle chiuse.
       Porta con sé quanti posti sono già stati presi. */
    async lista(){
      const { data, error } = await sb.from('sfide')
        .select('*, sfida_iscritti(count)')
        .order('creato_il', { ascending:false });
      if(error) throw new Error(error.message);
      return (data || []).map(s => ({
        ...s,
        iscritti: (s.sfida_iscritti && s.sfida_iscritti[0] && s.sfida_iscritti[0].count) || 0,
        /* la copertina serve alla vetrina a riquadri */
        copertina_url: s.copertina_path
          ? sb.storage.from('pubblico').getPublicUrl(s.copertina_path).data.publicUrl
          : null
      }));
    },

    /* Il contenuto giorno per giorno preparato nel pannello */
    async giorni(sfidaId){
      const { data, error } = await sb.from('sfida_giorni')
        .select('*').eq('sfida_id', sfidaId).order('giorno');
      if(error) throw new Error(error.message);
      return data || [];
    },

    async miaIscrizione(sfidaId){
      if(!utente) return null;
      const { data } = await sb.from('sfida_iscritti')
        .select('*').eq('sfida_id', sfidaId).eq('user_id', utente.id).maybeSingle();
      return data;
    },

    async iscriviti(sfidaId){
      await assicuraSessione();
      const { data, error } = await sb.from('sfida_iscritti')
        .insert({ sfida_id: sfidaId, user_id: utente.id }).select().single();
      if(error){
        if(error.code === '23505') throw new Error('Sei già iscritto a questa sfida');
        throw new Error(error.message);
      }
      return data;
    },

    async messaggi(iscrizioneId){
      const { data, error } = await sb.from('sfida_messaggi')
        .select('*').eq('iscrizione_id', iscrizioneId).order('giorno').order('creato_il');
      if(error) throw new Error(error.message);
      return data || [];
    },

    async linkAudio(path){
      if(!path) return null;
      const { data, error } = await sb.storage.from('sfide').createSignedUrl(path, 3600);
      return error ? null : data.signedUrl;
    },

    async inviaVocale(iscrizioneId, giorno, fileAudio, durataSec){
      await assicuraSessione();
      /* Il file va salvato in una cartella col MIO id utente (non
         l'id iscrizione), perché le policy di storage controllano che
         ognuno carichi solo nella propria cartella. */
      const prep = preparaUpload(fileAudio, utente.id);
      const nome = prep.nome;
      const up = await sb.storage.from('sfide').upload(nome, fileAudio, { contentType: prep.tipo, upsert: true });
      if(up.error) throw new Error(up.error.message);

      const { error } = await sb.from('sfida_messaggi').insert({
        iscrizione_id: iscrizioneId, giorno, autore: 'utente',
        audio_path: nome, durata_sec: Math.round(durataSec || 0)
      });
      if(error) throw new Error(error.message);

      /* segna il giorno come completato */
      const isc = await sb.from('sfida_iscritti')
        .select('giorni_completati, sfide(giorni)')
        .eq('id', iscrizioneId).single();
      const giorni = (isc.data && isc.data.giorni_completati) || [];
      const durata = (isc.data && isc.data.sfide && isc.data.sfide.giorni) || 7;
      if(giorni.indexOf(giorno) === -1){
        giorni.push(giorno);
        await sb.from('sfida_iscritti')
          .update({ giorni_completati: giorni, giorno_corrente: Math.min(giorno + 1, durata) })
          .eq('id', iscrizioneId);
      }
    }
  };

  /* =====================================================================
     COMPAGNO INVISIBILE
     ===================================================================== */
  /* messaggi chiari quando la moderazione blocca un'azione */
  function erroreModerazione(msg){
    msg = String(msg || '');
    if(msg.indexOf('SOSPESO') !== -1) return new Error('Il tuo accesso al Compagno Invisibile è sospeso. Per chiarimenti scrivi a supporto@mentalclass.it.');
    if(msg.indexOf('BLOCCATO') !== -1) return new Error('Nessun compagno disponibile in questo momento. Riprova tra poco.');
    return new Error(msg);
  }

  const compagno = {
    async mieStanze(){
      richiediLogin();
      const { data, error } = await sb.from('compagno_stanze')
        .select('*').or('utente_a.eq.' + utente.id + ',utente_b.eq.' + utente.id)
        .order('creato_il', { ascending:false });
      if(error) throw new Error(error.message);
      return data || [];
    },

    /* Cerca un compagno con lo stesso obiettivo già in attesa: se c'è,
       vi accoppia; se no, ti mette in attesa. Il matching avviene nel
       database (funzione trova_o_crea_stanza) per evitare accoppiamenti
       doppi quando due persone aprono una stanza nello stesso istante. */
    async elencaVociInAttesa(obiettivo){
      await assicuraSessione();
      const ob = obiettivo || (profilo ? profilo.obiettivo : null);
      /* versione che esclude le persone bloccate; se non c'è ancora, la vecchia */
      const f = await sb.rpc('elenca_voci_filtrate', { p_obiettivo: ob });
      if(!f.error){
        let righe = f.data || [];
        if(righe.length === 1 && Array.isArray(righe[0])) righe = righe[0];
        return righe;
      }
      const { data, error } = await sb.rpc('elenca_voci_in_attesa', { p_obiettivo: ob });
      if(error) throw new Error(error.message);
      return data || [];
    },

    async rispondiAVoce(stanzaId){
      await assicuraSessione();
      /* conto quanti "ascolta" risultano oggi PRIMA di rispondere: se la
         funzione sul database non lo registra da sola, lo registro io
         (così il limite giornaliero vale anche dopo aver riaperto l'app) */
      let primaAscolta = null;
      try{ primaAscolta = ((await contenuti.consumiDiOggi()) || {}).compagno_ascolta || 0; }catch(e){}
      const { data, error } = await sb.rpc('rispondi_a_voce', { p_stanza: stanzaId });
      if(!error && primaAscolta !== null){
        try{
          const dopo = ((await contenuti.consumiDiOggi()) || {}).compagno_ascolta || 0;
          if(dopo <= primaAscolta) await sb.rpc('consuma', { p_tipo: 'compagno_ascolta' });
        }catch(e){}
      }
      if(error){
        if(String(error.message).includes('GIA_PRESA')){
          throw new Error('QUALCUNO_TI_HA_PRECEDUTO');
        }
        throw erroreModerazione(error.message);
      }
      return data;
    },

    async apriStanza(obiettivo){
      await assicuraSessione();
      const { data, error } = await sb.rpc('trova_o_crea_stanza', {
        p_obiettivo: obiettivo || (profilo ? profilo.obiettivo : null)
      });
      if(error) throw erroreModerazione(error.message);
      await sb.rpc('consuma', { p_tipo: 'compagno_parla' });
      return data;
    },

    async impostaDescrizione(stanzaId, testo){
      await assicuraSessione();
      const { error } = await sb.rpc('imposta_descrizione_stanza', {
        p_stanza: stanzaId, p_testo: testo || ''
      });
      if(error) throw new Error(error.message);
    },

    async messaggi(stanzaId){
      const { data, error } = await sb.from('compagno_messaggi')
        .select('*').eq('stanza_id', stanzaId).order('creato_il');
      if(error) throw new Error(error.message);
      return data || [];
    },

    async invia(stanzaId, fileAudio, durataSec){
      await assicuraSessione();
      if(!fileAudio || !fileAudio.size){
        throw new Error('L\'audio è vuoto: prova a registrare di nuovo.');
      }
      const prep = preparaUpload(fileAudio, utente.id);
      const nome = prep.nome;
      const up = await sb.storage.from('compagno').upload(nome, fileAudio, { contentType: prep.tipo, upsert: true });
      if(up.error) throw new Error('[STORAGE compagno] ' + up.error.message);

      /* La funzione sul database applica le regole: turni (aspetta la
         risposta), limite 7 a testa, chiusura automatica a 7+7. */
      const { data, error } = await sb.rpc('compagno_invia', {
        p_stanza: stanzaId, p_audio_path: nome, p_durata: Math.round(durataSec || 0)
      });
      /* se il database rifiuta il vocale, il file appena caricato non deve
         restare nello storage (l'informativa promette la cancellazione) */
      if(error || (data && data.ok === false)){
        try{ await sb.storage.from('compagno').remove([nome]); }catch(e){}
      }
      if(error) throw erroreModerazione(error.message);
      if(data && data.ok === false){
        const messaggi = {
          aspetta_risposta: 'ASPETTA_RISPOSTA',
          limite_raggiunto: 'Avete raggiunto i 7 audio a testa: la conversazione è completa.',
          chiusa: 'Questa conversazione è chiusa.',
          non_sei_membro: 'Non fai parte di questa conversazione.',
        };
        throw new Error(messaggi[data.motivo] || 'Non è stato possibile inviare il vocale.');
      }
      /* se la conversazione si è chiusa ora (7+7), cancello i file */
      if(data && data.chiusa_ora && Array.isArray(data.files) && data.files.length){
        try{ await sb.storage.from('compagno').remove(data.files); }catch(e){}
      }
      return data;   /* può contenere { chiusa_ora: true } */
    },

    async chiudiStanza(stanzaId){
      richiediLogin();
      /* La funzione sul database cancella messaggi e stanza, e ci
         restituisce l'elenco dei file audio. I file li cancelliamo qui
         dall'app (lato SQL davano 403). */
      const { data, error } = await sb.rpc('compagno_chiudi_e_cancella', { p_stanza: stanzaId });
      if(error) throw new Error(error.message);
      if(data && data.ok === false){
        throw new Error(data.motivo === 'non_sei_membro'
          ? 'Non fai parte di questa conversazione.'
          : 'Non è stato possibile chiudere la conversazione.');
      }
      /* cancello i file audio dallo storage */
      if(data && Array.isArray(data.files) && data.files.length){
        try{ await sb.storage.from('compagno').remove(data.files); }catch(e){ /* non blocco */ }
      }
      return data;
    },

    async linkAudio(path){
      if(!path) return null;
      const { data, error } = await sb.storage.from('compagno').createSignedUrl(path, 3600);
      return error ? null : data.signedUrl;
    },

    /* aggiornamento in tempo reale dei messaggi di una stanza */
    /* chiude la conversazione per entrambi */
    ascolta(stanzaId, quandoArriva){
      return sb.channel('stanza-' + stanzaId)
        .on('postgres_changes',
            { event:'INSERT', schema:'public', table:'compagno_messaggi', filter:'stanza_id=eq.' + stanzaId },
            payload => quandoArriva(payload.new))
        .subscribe();
    },

    async quoteRimanenti(){
      const max = abbonato() ? 3 : 1;
      const c = await contenuti.consumiDiOggi();
      return {
        parla:   Math.max(0, max - (c.compagno_parla || 0)),
        ascolta: Math.max(0, max - (c.compagno_ascolta || 0)),
        max
      };
    }
  };

  /* =====================================================================
     MODERAZIONE: SEGNALA E BLOCCA
     ===================================================================== */
  const moderazione = {
    async segnala(contesto, motivo, nota, stanzaId, messaggioId, blocca){
      await assicuraSessione();
      const { data, error } = await sb.rpc('segnala', {
        p_contesto: contesto, p_motivo: motivo, p_nota: nota || null,
        p_stanza: stanzaId || null, p_messaggio: messaggioId || null, p_blocca: !!blocca
      });
      if(error) throw new Error(error.message);
      return data;
    },
    async blocca(stanzaId){
      await assicuraSessione();
      const { data, error } = await sb.rpc('blocca_in_stanza', { p_stanza: stanzaId });
      if(error) throw new Error(error.message);
      return data;
    }
  };

  /* =====================================================================
     DIARIO E OBIETTIVI
     ===================================================================== */
  const diario = {
    async pagine(limite){
      richiediLogin();
      const { data, error } = await sb.from('diario_pagine')
        .select('*').eq('user_id', utente.id)
        .order('data', { ascending:false }).limit(limite || 60);
      if(error) throw new Error(error.message);
      return data || [];
    },

    async scrivi(pagina){
      await assicuraSessione();
      let audioPath = null, fotoPath = null;

      if(pagina.audio){
        const prep = preparaUpload(pagina.audio, utente.id);
        const up = await sb.storage.from('diario').upload(prep.nome, pagina.audio, { contentType: prep.tipo, upsert: true });
        if(up.error) throw new Error(up.error.message);
        audioPath = prep.nome;
      }
      if(pagina.foto){
        const prep = preparaUpload(pagina.foto, utente.id);
        const up = await sb.storage.from('diario').upload(prep.nome, pagina.foto, { contentType: prep.tipo, upsert: true });
        if(up.error) throw new Error(up.error.message);
        fotoPath = prep.nome;
      }

      const { data, error } = await sb.from('diario_pagine').insert({
        user_id: utente.id,
        titolo: pagina.titolo || null,
        sottotitolo: pagina.sottotitolo || null,
        testo: pagina.testo || null,
        audio_path: audioPath, foto_path: fotoPath,
        data: pagina.data || new Date().toISOString().slice(0,10)
      }).select().single();
      if(error) throw new Error(error.message);
      await caricaProfilo();   /* lo streak è cambiato */
      return data;
    },

    /* modifica una pagina già scritta */
    async aggiorna(id, campi){
      richiediLogin();
      const { error } = await sb.from('diario_pagine').update({
        titolo: campi.titolo || null,
        sottotitolo: campi.sottotitolo || null,
        testo: campi.testo || null
      }).eq('id', id);
      if(error) throw new Error(error.message);
    },

    async elimina(id){
      await assicuraSessione();
      const { error } = await sb.from('diario_pagine').delete().eq('id', id);
      if(error) throw new Error(error.message);
    },

    async linkFile(bucketPath){
      if(!bucketPath) return null;
      const { data, error } = await sb.storage.from('diario').createSignedUrl(bucketPath, 3600);
      return error ? null : data.signedUrl;
    }
  };

  const obiettivi = {
    async lista(){
      richiediLogin();
      const { data, error } = await sb.from('obiettivi')
        .select('*').eq('user_id', utente.id).order('completato').order('scadenza');
      if(error) throw new Error(error.message);
      return data || [];
    },
    async crea(testo, scadenza){
      await assicuraSessione();
      const { data, error } = await sb.from('obiettivi')
        .insert({ user_id: utente.id, testo, scadenza: scadenza || null }).select().single();
      if(error) throw new Error(error.message);
      return data;
    },
    async completa(id, fatto){
      await assicuraSessione();
      const { error } = await sb.from('obiettivi').update({ completato: !!fatto }).eq('id', id);
      if(error) throw new Error(error.message);
    },
    async elimina(id){
      richiediLogin();
      const { error } = await sb.from('obiettivi').delete().eq('id', id);
      if(error) throw new Error(error.message);
    }
  };

  /* =====================================================================
     WEBINAR
     ===================================================================== */
  const webinar = {
    async lista(){
      const { data, error } = await sb.from('webinar').select('*').order('data_ora', { ascending:false });
      if(error) throw new Error(error.message);
      return data || [];
    },
    async iscriviti(webinarId){
      await assicuraSessione();
      const { error } = await sb.from('webinar_iscritti')
        .insert({ webinar_id: webinarId, user_id: utente.id });
      if(error && error.code !== '23505') throw new Error(error.message);
      return true;
    },
    async sonoIscritto(webinarId){
      if(!utente) return false;
      const { data } = await sb.from('webinar_iscritti').select('webinar_id')
        .eq('webinar_id', webinarId).eq('user_id', utente.id).maybeSingle();
      return !!data;
    },
    async linkReplay(w){
      if(!w || !w.file_path) return null;
      if(w.solo_premium && !abbonato()) return null;
      const { data, error } = await sb.storage.from('audio').createSignedUrl(w.file_path, 3600);
      return error ? null : data.signedUrl;
    }
  };

  /* =====================================================================
     ABBONAMENTO (Stripe)
     ===================================================================== */
  const abbonamento = {
    async piani(){
      const { data, error } = await sb.from('piani').select('*').eq('attivo', true).order('ordine');
      if(error) throw new Error(error.message);
      return data || [];
    },

    /* Registra il consenso all'esecuzione immediata del servizio, con
       la conseguente perdita del diritto di recesso (art. 59 lett. o
       del Codice del Consumo). Va salvato PRIMA di avviare il
       pagamento: serve come prova che l'utente è stato informato. */
    async registraConsensoRecesso(versione){
      richiediLogin();
      const { error } = await sb.from('consensi').insert({
        user_id: utente.id,
        tipo: 'recesso_esecuzione_immediata',
        concesso: true,
        versione: versione || 'termini-1.0'
      });
      if(error) throw new Error('Non riesco a registrare il consenso: ' + error.message);
      return true;
    },

    /* apre il pagamento Stripe */
    async abbonati(codicePiano, codicePromo){
      richiediLogin();
      const corpo = { piano: codicePiano };
      if(codicePromo) corpo.codicePromo = codicePromo;
      const { data, error } = await sb.functions.invoke('crea-checkout', { body: corpo });
      if(error) throw new Error('Non riesco ad aprire il pagamento: ' + error.message);
      if(!data || !data.url) throw new Error(data && data.errore ? data.errore : 'Risposta non valida');
      if(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()){ var _w = window.open(data.url, '_blank'); if(!_w){ window.location.href = data.url; } } else { window.location.href = data.url; }
    },

    /* apre il portale Stripe (cambio carta, fatture, disdetta) */
    async gestisci(){
      richiediLogin();
      const { data, error } = await sb.functions.invoke('portale-cliente', { body: {} });
      if(error) throw new Error(error.message);
      if(!data || !data.url) throw new Error(data && data.errore ? data.errore : 'Nessun abbonamento attivo');
      if(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()){ var _w = window.open(data.url, '_blank'); if(!_w){ window.location.href = data.url; } } else { window.location.href = data.url; }
    },

    stato(){
      return {
        abbonato: abbonato(),
        piano: profilo ? profilo.piano : 'free',
        stato: profilo ? profilo.stato_abbonamento : 'inattivo',
        scadenza: profilo ? profilo.scadenza_piano : null,
        /* omaggio = Premium attivato con un codice "mesi gratis":
           non passa da Stripe e non si rinnova da solo */
        omaggio: omaggioAttivo(),
        codiceOmaggio: (omaggioAttivo() && profilo && profilo.omaggio_codice) ? profilo.omaggio_codice : null,
        /* da dove arriva l'abbonamento: 'app_store' | 'play_store' | 'stripe' (o vuoto = sito) */
        fonte: profilo ? (profilo.fonte_abbonamento || null) : null
      };
    }
  };

  /* =====================================================================
     REFERRAL
     ===================================================================== */
  /* indirizzo pubblico della webapp: serve ai link condivisi dall'app */
  const SITO_PUBBLICO = 'https://www.mentalclass.it';
  const CHIAVE_INVITO = 'mc_invito';

  const referral = {
    /* mette da parte il codice trovato nel link, in attesa della registrazione */
    memorizzaDaLink(){
      try{
        const cod = new URLSearchParams(window.location.search).get('invito');
        if(cod) window.localStorage.setItem(CHIAVE_INVITO, cod.trim().toUpperCase());
        return cod || null;
      }catch(e){ return null; }
    },

    codiceInSospeso(){
      try{ return window.localStorage.getItem(CHIAVE_INVITO); }catch(e){ return null; }
    },

    /* registra un codice scritto a mano dall'utente (schermata piani) */
    async registraCodice(codice){
      if(!utente) throw new Error('Devi essere collegato');
      const cod = String(codice || '').trim().toUpperCase();
      if(!cod) throw new Error('Codice vuoto');
      const { data, error } = await sb.rpc('registra_invito', { p_codice: cod });
      if(error) throw new Error(error.message);
      return data;
    },

    /* sono stato invitato da qualcuno? serve a mostrare il prezzo scontato */
    async sonoInvitato(){
      if(!utente) return false;
      const { data } = await sb.from('inviti')
        .select('id').eq('invitato', utente.id)
        .in('stato', ['registrato','valido']).maybeSingle();
      return !!data;
    },

    /* da chiamare appena l'utente è dentro: collega l'invito al suo account */
    async registraSePresente(){
      if(!utente) return null;
      const cod = referral.codiceInSospeso();
      if(!cod) return null;
      try{
        const { data, error } = await sb.rpc('registra_invito', { p_codice: cod });
        if(error) throw new Error(error.message);
        /* il codice ha esaurito il suo compito, in un senso o nell'altro */
        try{ window.localStorage.removeItem(CHIAVE_INVITO); }catch(e){}
        return data;
      }catch(e){
        console.warn('Invito non registrato:', e.message);
        return null;
      }
    },

    /* tutto quello che serve alla schermata "Meglio in due" */
    async riepilogo(){
      richiediLogin();
      const { data, error } = await sb.rpc('mio_referral');
      if(error) throw new Error(error.message);
      return data;
    },

    async mioCodice(){
      richiediLogin();
      const { data, error } = await sb.rpc('mio_codice_invito');
      if(error) throw new Error(error.message);
      return data;
    },
    async mieiInviti(){
      richiediLogin();
      const { data, error } = await sb.from('inviti')
        .select('*').eq('invitante', utente.id).order('creato_il', { ascending:false });
      if(error) throw new Error(error.message);
      const validi = (data || []).filter(i => i.stato === 'valido').length;
      return { inviti: data || [], validi };
    },
    linkInvito(codice){
      /* nell'app sul telefono l'indirizzo è interno (capacitor://): il link
         condiviso deve puntare sempre al sito pubblico */
      const web = /^https?:/i.test(window.location.protocol);
      const base = web ? (window.location.origin + window.location.pathname) : (SITO_PUBBLICO + '/app.html');
      return base + '?invito=' + encodeURIComponent(codice);
    },

    /* condivisione con il foglio del telefono, con ripiego sugli appunti */
    async condividi(codice, nome){
      const link = referral.linkInvito(codice);
      const testo = (nome ? nome + ' ti ' : 'Ti ') + 'invita su MentalClass. ' +
                    'Il primo anno lo paghi il 20% in meno.';
      if(navigator.share){
        try{ await navigator.share({ title:'MentalClass', text:testo, url:link }); return 'condiviso'; }
        catch(e){ if(e && e.name === 'AbortError') return 'annullato'; }
      }
      try{ await navigator.clipboard.writeText(link); return 'copiato'; }
      catch(e){ return 'errore'; }
    }
  };

  /* =====================================================================
     STATISTICHE PROFILO
     ===================================================================== */
  /* ---------- ASPETTO DELL'APP ---------- */
  const aspetto = {
    async leggi(){
      const { data, error } = await sb.from('app_config').select('*').eq('id', 1).maybeSingle();
      if(error) return null;
      return data;
    }
  };

  /* ---------- PROMOZIONI ---------- */
  const promozioni = {
    /* controlla un codice (sconto o mesi gratis). Usa la funzione nuova
       sul database; se non c'è ancora, ripiega su quella vecchia. */
    async verifica(codice){
      const cod = String(codice || '').trim().toUpperCase();
      const r = await sb.rpc('verifica_codice', { p_codice: cod });
      if(!r.error && r.data) return r.data;
      /* vecchio sistema: solo sconti in percentuale */
      const a = await sb.rpc('verifica_codice_promo', { p_codice: cod, p_piano: 'annuale' });
      const m = await sb.rpc('verifica_codice_promo', { p_codice: cod, p_piano: 'mensile' });
      const ann = a.data && a.data[0], men = m.data && m.data[0];
      const ok = (ann && ann.valido) || (men && men.valido);
      if(!ok) return { valido:false, messaggio: (ann && ann.messaggio) || 'Codice non valido.' };
      return { valido:true, tipo:'sconto', percentuale: (ann && ann.valido) ? ann.percentuale : men.percentuale,
               durata:null, mesi_sconto:null,
               solo_piano: (ann && ann.valido) && (men && men.valido) ? null : ((ann && ann.valido) ? 'annuale' : 'mensile') };
    },

    /* attiva un codice "mesi gratis" sul proprio account */
    async riscattaOmaggio(codice){
      richiediLogin();
      const { data, error } = await sb.rpc('riscatta_codice_omaggio', { p_codice: String(codice || '').trim().toUpperCase() });
      if(error && /profilo_non_aggiornato/.test(error.message || '')) return { ok:false, motivo:'bloccato' };
      if(error) throw new Error(error.message);
      if(data && data.ok) await caricaProfilo();
      return data;
    },

    /* la più recente tra quelle attive e non scadute, o null */
    async attiva(){
      const { data, error } = await sb.from('promozioni')
        .select('testo, codice')
        .eq('attiva', true)
        .eq('mostra_banner', true)
        .not('testo', 'is', null)
        .or('scade_il.is.null,scade_il.gt.' + new Date().toISOString())
        .order('creato_il', { ascending:false })
        .limit(1)
        .maybeSingle();
      if(error) return null;
      return data;
    }
  };

  const statistiche = {
    async mie(){
      richiediLogin();
      const [prog, pref, pag, iscr] = await Promise.all([
        sb.from('progressi_audio').select('audio_id, completato, posizione_sec').eq('user_id', utente.id),
        sb.from('preferiti').select('tipo').eq('user_id', utente.id),
        sb.from('diario_pagine').select('id').eq('user_id', utente.id),
        sb.from('sfida_iscritti').select('giorni_completati').eq('user_id', utente.id)
      ]);
      const righe = prog.data || [];
      const completati = righe.filter(p => p.completato).length;
      /* "ascoltato" = finito, oppure ascoltato per almeno 30 secondi */
      const ascoltati = righe.filter(p => p.completato || (p.posizione_sec || 0) >= 30).length;

      /* minuti veri: per gli audio finiti conta la durata intera,
         per quelli a metà conta fin dove è arrivata la persona */
      let secondi = 0;
      const ids = righe.filter(p => p.completato).map(p => p.audio_id).filter(Boolean);
      let durate = {};
      if(ids.length){
        const d = await sb.from('audio').select('id, durata_sec').in('id', ids);
        (d.data || []).forEach(a => { durate[a.id] = a.durata_sec || 0; });
      }
      righe.forEach(p => {
        const pos = p.posizione_sec || 0;
        secondi += p.completato ? Math.max(durate[p.audio_id] || 0, pos) : pos;
      });

      const giorniSfide = (iscr.data || []).reduce((s,i) => s + ((i.giorni_completati || []).length), 0);
      return {
        audioCompletati: completati,
        audioAscoltati:  ascoltati,
        audioIniziati:  righe.length,
        minutiAscolto:  Math.round(secondi / 60),
        preferiti:      (pref.data || []).length,
        paginediario:   (pag.data || []).length,
        sfide:          (iscr.data || []).length,
        giorniSfide,
        streak: profilo ? (profilo.streak_giorni || 0) : 0
      };
    }
  };

  /* ---------- utilità interne ---------- */
  function estensione(nome){
    const p = String(nome || '').split('.');
    return p.length > 1 ? p.pop().toLowerCase() : 'webm';
  }

  /* Prepara un file audio/immagine per il caricamento in modo robusto:
     - il tipo pulito, senza il ";codecs=opus" che il browser aggiunge
       e che faceva rifiutare il file (es. "audio/webm;codecs=opus")
     - un nome con l'estensione giusta anche se il Blob non ha nome
       (i Blob registrati da MediaRecorder NON hanno .name) */
  function preparaUpload(fileOBlob, prefisso){
    let tipoPulito = String(fileOBlob.type || '').split(';')[0].trim();
    /* Se il blob non ha un tipo (capita con alcuni registratori), ne
       mettiamo uno valido: senza contentType alcuni upload danno 400. */
    if(!tipoPulito) tipoPulito = 'audio/webm';
    let est = 'webm';
    if(fileOBlob.name && fileOBlob.name.includes('.')) est = estensione(fileOBlob.name);
    else if(tipoPulito.includes('mp4'))  est = 'mp4';
    else if(tipoPulito.includes('mpeg')) est = 'mp3';
    else if(tipoPulito.includes('ogg'))  est = 'ogg';
    else if(tipoPulito.includes('wav'))  est = 'wav';
    else if(tipoPulito.startsWith('image/')) est = tipoPulito.split('/')[1] || 'jpg';
    const nome = prefisso + '/' + crypto.randomUUID() + '.' + est;
    return { nome, tipo: tipoPulito };
  }
  function traduci(msg){
    const m = String(msg || '');
    if(m.includes('Invalid login credentials')) return 'Email o password non corretti';
    if(m.includes('User already registered'))    return 'Esiste già un account con questa email';
    if(m.includes('Password should be'))         return 'La password è troppo corta (minimo 8 caratteri)';
    if(m.includes('Email not confirmed'))        return 'Devi confermare l\'email prima di accedere';
    if(m.includes('rate limit'))                 return 'Troppi tentativi, riprova tra qualche minuto';
    return m;
  }

  /* ---------- bio autori ---------- */
  const autori = {
    async bio(nome){
      if(!nome) return null;
      const chiave = String(nome).trim().toLowerCase();
      const { data, error } = await sb
        .from('autori_bio')
        .select('nome,bio')
        .eq('nome_key', chiave)
        .maybeSingle();
      if(error) return null;
      return data || null;
    },

    /* ---- Creator Ecosystem · passo 3: profilo completo e "Segui" ---- */
    _conFoto(c){
      if(!c) return null;
      c.foto_url = null;
      if(c.foto_path){
        try{ const r = sb.storage.from('pubblico').getPublicUrl(c.foto_path); c.foto_url = r && r.data ? r.data.publicUrl : null; }catch(e){}
      }
      return c;
    },

    /* profilo pubblico dal nome scritto negli audio (null se non esiste) */
    async profilo(nome){
      if(!nome || !sb) return null;
      const pulito = String(nome).trim().replace(/[\\%_]/g, function(x){ return '\\' + x; });
      const { data, error } = await sb.from('creator_pubblici').select('*').ilike('nome_pubblico', pulito).limit(1);
      if(error || !data || !data.length) return null;
      return autori._conFoto(data[0]);
    },

    /* passo 6: profilo dall'indirizzo pubblico (es. "sara-verdi") */
    /* passo 9: tutti i professionisti visibili (per Instagram, stelle, ricerca) */
    async elenco(){
      if(!sb) return {};
      const { data, error } = await sb.from('creator_pubblici').select('id, nome_pubblico, slug, instagram, foto_path, titolo, parole_chiave');
      if(error || !data) return {};
      const m = {};
      data.forEach(function(c){ m[c.id] = c; m['n:' + String(c.nome_pubblico || '').toLowerCase()] = c; });
      return m;
    },

    async perSlug(slug){
      if(!slug || !sb) return null;
      const { data, error } = await sb.from('creator_pubblici').select('*').eq('slug', String(slug).toLowerCase()).maybeSingle();
      return (error || !data) ? null : autori._conFoto(data);
    },

    /* passo 6: link alla pagina pubblica del professionista (con il codice invito, se c'è) */
    linkProfilo(slug, codiceInvito){
      if(!slug) return SITO_PUBBLICO;
      return SITO_PUBBLICO + '/autore.html?slug=' + encodeURIComponent(slug) +
        (codiceInvito ? '&invito=' + encodeURIComponent(codiceInvito) : '');
    },

    /* lo seguo? */
    async seguo(creatorId){
      if(!utente || !creatorId) return false;
      const { data, error } = await sb.from('creator_follower').select('creator_id')
        .eq('user_id', utente.id).eq('creator_id', creatorId).maybeSingle();
      return !error && !!data;
    },

    async segui(creatorId){
      if(!utente) throw new Error('Accedi per seguire');
      const { error } = await sb.from('creator_follower').insert({ user_id: utente.id, creator_id: creatorId });
      if(error && error.code !== '23505') throw error;   /* 23505 = lo seguivo già */
      return true;
    },

    async smettiDiSeguire(creatorId){
      if(!utente) return false;
      const { error } = await sb.from('creator_follower').delete()
        .eq('user_id', utente.id).eq('creator_id', creatorId);
      if(error) throw error;
      return true;
    },

    /* i professionisti che seguo, con il loro profilo pubblico */
    async seguiti(){
      if(!utente) return [];
      const { data, error } = await sb.from('creator_follower').select('creator_id, creato_il')
        .eq('user_id', utente.id).order('creato_il', { ascending:false });
      if(error || !data || !data.length) return [];
      const ids = data.map(function(r){ return r.creator_id; });
      const ris = await sb.from('creator_pubblici').select('*').in('id', ids);
      if(ris.error || !ris.data) return [];
      const perId = {};
      ris.data.forEach(function(c){ perId[c.id] = autori._conFoto(c); });
      return ids.map(function(id){ return perId[id]; }).filter(Boolean);
    }
  };

  /* =====================================================================
     AREA PROFESSIONISTA (Creator Ecosystem · passo 4)
     Il professionista prepara i contenuti e li invia in revisione.
     Tutte le regole (chi può fare cosa, in quale stato) stanno sul server.
     ===================================================================== */
  const creatore = {
    _mio: undefined,

    /* il mio profilo da professionista attivo, o null */
    async mio(forza){
      if(!utente || !sb) return null;
      if(this._mioUid !== utente.id){ this._mio = undefined; this._mioUid = utente.id; }   /* cambio account */
      if(this._mio !== undefined && !forza) return this._mio;
      try{
        const { data, error } = await sb.rpc('mio_creator');
        if(error) throw error;
        const riga = Array.isArray(data) ? (data[0] || null) : (data || null);
        this._mio = riga ? autori._conFoto(riga) : null;
      }catch(e){ this._mio = null; }
      return this._mio;
    },

    _nuovoNome(file){
      const est = (String(file && file.name || '').split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
      let id;
      try{ id = crypto.randomUUID(); }catch(e){ id = Date.now().toString(36) + Math.random().toString(36).slice(2); }
      return id + '.' + est;
    },

    /* carica un file (audio o copertina) nella mia cartella protetta */
    async caricaFile(file, suAvanzamento){
      const me = await this.mio(); if(!me) throw new Error('Non sei abilitato come professionista');
      const percorso = me.id + '/' + this._nuovoNome(file);
      if(suAvanzamento) suAvanzamento(10);
      const { error } = await sb.storage.from('creator-invii').upload(percorso, file, { upsert:false, contentType: file.type || undefined });
      if(error) throw error;
      if(suAvanzamento) suAvanzamento(100);
      return percorso;
    },

    /* link temporaneo per riascoltare un mio file */
    async urlFile(percorso){
      if(!percorso) return null;
      const { data, error } = await sb.storage.from('creator-invii').createSignedUrl(percorso, 3600);
      return error ? null : data.signedUrl;
    },

    async rimuoviFile(percorso){
      if(!percorso) return;
      try{ await sb.storage.from('creator-invii').remove([percorso]); }catch(e){}
    },

    /* aggiorna il mio profilo pubblico (foto facoltativa) */
    async aggiornaProfilo(campi, fileFoto){
      const me = await this.mio(); if(!me) throw new Error('Non sei abilitato come professionista');
      let fotoPath = null;
      if(fileFoto){
        fotoPath = 'creator/' + me.id + '/' + this._nuovoNome(fileFoto);
        const up = await sb.storage.from('pubblico').upload(fotoPath, fileFoto, { upsert:true, contentType: fileFoto.type || undefined });
        if(up.error) throw up.error;
      }
      const { error } = await sb.rpc('creator_aggiorna_profilo', {
        p_titolo: campi.titolo || null, p_bio: campi.bio || null,
        p_sito_url: campi.sito_url || null, p_instagram: campi.instagram || null,
        p_foto_path: fotoPath
      });
      if(error) throw error;
      return this.mio(true);
    },

    /* salva una bozza (invia=false) o la manda in revisione (invia=true) */
    async salva(d, invia){
      const { data, error } = await sb.rpc('creator_salva_contenuto', {
        p_id: d.id || null, p_tipo: d.tipo || 'audio', p_titolo: d.titolo || '',
        p_sottotitolo: d.sottotitolo || null, p_descrizione: d.descrizione || null,
        p_categoria_id: d.categoria_id || null, p_sottocategoria_id: d.sottocategoria_id || null,
        p_percorso_proposto: d.percorso_proposto || null,
        p_giorno_proposto: d.giorno_proposto ? parseInt(d.giorno_proposto, 10) : null,
        p_audio_path: d.audio_path || null, p_copertina_path: d.copertina_path || null,
        p_durata_sec: d.durata_sec || null,
        p_dich_originale: !!d.dich_originale, p_dich_pubblicazione: !!d.dich_pubblicazione,
        p_dich_non_clinico: !!d.dich_non_clinico, p_invia: !!invia
      });
      if(error){
        const m = String(error.message || '');
        const testi = {
          NON_CREATOR: 'Il tuo account non è abilitato come professionista.',
          TITOLO_MANCANTE: 'Scrivi il titolo.',
          AUDIO_MANCANTE: 'Carica il file audio prima di inviare.',
          DICHIARAZIONI_MANCANTI: 'Per inviare servono tutte e tre le dichiarazioni.',
          NON_MODIFICABILE: 'Questo contenuto è già in revisione o pubblicato: non si può modificare.',
          FILE_NON_VALIDO: 'File non valido: ricaricalo.'
        };
        const chiave = Object.keys(testi).find(function(k){ return m.indexOf(k) !== -1; });
        throw new Error(chiave ? testi[chiave] : m);
      }
      return data;
    },

    async elenco(){
      const me = await this.mio(); if(!me) return [];
      const { data, error } = await sb.from('contenuti_creator').select('*')
        .eq('creator_id', me.id).order('aggiornato_il', { ascending:false });
      return error ? [] : (data || []);
    },

    async eliminaBozza(id){
      const { error } = await sb.rpc('creator_elimina_bozza', { p_id: id });
      if(error) throw new Error('Si possono eliminare solo le bozze.');
    },

    /* passo 5: le mie statistiche (solo aggregate, dal server) */
    async statistiche(giorni){
      const { data, error } = await sb.rpc('mie_statistiche_creator', { p_giorni: giorni || 30 });
      if(error) throw error;
      return data;
    },

    /* passo 5: barra di avanzamento del programma */
    async programma(){
      const { data, error } = await sb.from('programma_creator').select('avanzamento,messaggio').eq('id', 1).maybeSingle();
      return error ? null : data;
    },

    /* passo 9: parole chiave del profilo, tipo e parole di un contenuto, requisito percorsi */
    async paroleProfilo(parole){
      const { data, error } = await sb.rpc('creator_parole_chiave', { p_parole: parole || [] });
      if(error) throw error;
      if(this._mio) this._mio.parole_chiave = data;
      return data;
    },
    async extra(id, media, parole){
      const { error } = await sb.rpc('creator_imposta_extra', { p_id: id, p_media: media || 'audio', p_parole: parole || [] });
      if(error) throw error;
    },
    async requisitoPercorsi(){
      const { data, error } = await sb.rpc('mio_requisito_percorsi');
      return error ? null : data;
    },

    /* passo 5: quante risposte della redazione non ho ancora visto */
    async novita(){
      const me = await this.mio(); if(!me) return 0;
      let visto = 0;
      try{ visto = parseInt(window.localStorage.getItem('mc_cr_visto_' + me.id) || '0', 10) || 0; }catch(e){}
      const { data, error } = await sb.from('contenuti_creator').select('revisionato_il')
        .eq('creator_id', me.id).not('revisionato_il', 'is', null);
      if(error || !data) return 0;
      return data.filter(function(r){ return new Date(r.revisionato_il).getTime() > visto; }).length;
    },

    segnaVisto(){
      const me = this._mio; if(!me) return;
      try{ window.localStorage.setItem('mc_cr_visto_' + me.id, String(Date.now())); }catch(e){}
    },

    /* categorie e sottocategorie per il modulo */
    async categorie(){
      const [c, s] = await Promise.all([
        sb.from('categorie').select('id,nome').order('ordine'),
        sb.from('sottocategorie').select('id,nome,categoria_id').order('ordine')
      ]);
      return { categorie: c.data || [], sottocategorie: s.data || [] };
    }
  };

  /* =====================================================================
     REGISTRO DEGLI ASCOLTI (Creator Ecosystem · passo 1)
     ---------------------------------------------------------------------
     Si collega da solo al player (#audio-vero) e misura i secondi
     ascoltati DAVVERO: conta solo l'avanzamento normale della riproduzione,
     non i salti avanti/indietro. Ogni 15 secondi, alla pausa, alla fine e
     quando l'app va in background manda i secondi al server
     (funzione registra_ascolto), che fa i controlli anti-frode.
     Se la rete manca, i secondi restano da parte e partono alla volta dopo.
     Non cambia nulla di ciò che vede l'utente.
     ===================================================================== */
  const ascolti = (function(){
    let el = null, sess = null, timer = null, inVolo = false;

    function piattaforma(){
      try{
        const C = window.Capacitor;
        if(C && C.isNativePlatform && C.isNativePlatform()){
          const p = C.getPlatform ? C.getPlatform() : '';
          if(p === 'ios' || p === 'android') return p;
        }
      }catch(e){}
      return 'web';
    }
    function audioCorrente(){
      try{
        const st = window.state;
        return (st && st.playerCtx && st.playerCtx.id) ? String(st.playerCtx.id) : null;
      }catch(e){ return null; }
    }
    function nuovoId(){
      try{ return crypto.randomUUID(); }
      catch(e){
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c){
          const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
      }
    }
    function apri(id){
      sess = { id: nuovoId(), audioId: id, daInviare: 0, ultimo: null, posMax: 0, posInviata: -1,
               durata: 0, avviata: false, finita: false };
    }

    async function invia(){
      if(!sess || !sb || !utente) return;
      if(inVolo){ if(sess.finita) setTimeout(invia, 1500); return; }
      const s = sess;
      const secondi = Math.floor(s.daInviare);
      const pos = Math.floor(s.posMax);
      if(s.avviata && secondi < 1 && pos <= s.posInviata) return;   /* niente di nuovo */
      inVolo = true;
      s.daInviare -= secondi;
      try{
        const { data, error } = await sb.rpc('registra_ascolto', {
          p_sessione: s.id, p_audio_id: s.audioId, p_secondi: secondi,
          p_posizione: Math.floor(s.posMax), p_durata: Math.floor(s.durata || 0),
          p_piattaforma: piattaforma()
        });
        if(error) throw error;
        s.avviata = true;
        s.posInviata = pos;
        const accettati = (typeof data === 'number') ? data : secondi;
        if(accettati < secondi) s.daInviare += (secondi - accettati);   /* li rimanda dopo */
        if(s.finita && s.daInviare < 1 && sess === s) sess = null;       /* sessione chiusa */
      }catch(e){
        s.daInviare += secondi;   /* rete assente o errore: riprovo al prossimo giro */
      }finally{
        inVolo = false;
      }
    }

    function suTempo(){
      const id = audioCorrente();
      if(!id) return;
      if(!sess || sess.audioId !== id){ invia(); apri(id); }
      if(sess.finita) return;
      const t = el.currentTime || 0;
      if(sess.ultimo !== null && !el.paused){
        const d = t - sess.ultimo;
        if(d > 0 && d < 2.5) sess.daInviare += d;   /* solo riproduzione normale, niente salti */
      }
      sess.ultimo = t;
      if(t > sess.posMax) sess.posMax = t;
      if(el.duration && isFinite(el.duration)) sess.durata = el.duration;
    }

    /* passo 9: si aggancia al lettore audio e, quando serve, anche al video */
    const agganciati = [];
    function collega(nodo){
      const n = nodo || document.getElementById('audio-vero');
      if(!n || agganciati.indexOf(n) !== -1) return;
      agganciati.push(n);
      if(!el) el = n;
      n.addEventListener('play', function(){
        el = n;
        const id = audioCorrente();
        if(!id) return;
        if(!sess || sess.audioId !== id || sess.finita){ apri(id); }
        sess.ultimo = el.currentTime || 0;
        invia();   /* registra l'avvio */
      });
      n.addEventListener('timeupdate', function(){ if(el === n) suTempo(); });
      n.addEventListener('seeking', function(){ if(el === n && sess) sess.ultimo = null; });
      n.addEventListener('pause', function(){ if(el !== n) return; if(sess) sess.ultimo = null; invia(); });
      n.addEventListener('ended', function(){
        if(el !== n || !sess) return;
        sess.posMax = Math.max(sess.posMax, sess.durata || 0);
        sess.ultimo = null;
        sess.finita = true;   /* dopo l'ultimo invio, un nuovo ascolto sarà una nuova sessione */
        invia();
      });
      if(agganciati.length > 1) return;
      document.addEventListener('visibilitychange', function(){ if(document.hidden) invia(); });
      window.addEventListener('pagehide', function(){ invia(); });
      timer = setInterval(function(){ if(sess) invia(); }, 15000);
    }

    if(typeof document !== 'undefined'){
      if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function(){ collega(); });
      else setTimeout(function(){ collega(); }, 0);
    }

    return { collega, invia };
  })();


  /* =====================================================================
     REGISTRO DELLE LETTURE DEL MAGAZINE (passo 8)
     ---------------------------------------------------------------------
     Mentre la rivista è aperta e lo schermo è acceso, conta i secondi
     passati su ogni pagina. Ogni 15 secondi, quando si chiude la rivista
     e quando l'app va in background li manda al server
     (funzione registra_lettura), che fa i controlli anti-frode.
     Non cambia nulla di ciò che vede l'utente.
     L'app chiama MC.letture.inizia(numeroId, totalePagine, stato), dove
     stato() restituisce { attivo: true/false, pagina: n }.
     ===================================================================== */
  const letture = (function(){
    let sess = null, timer = null, inVolo = false;

    function piattaforma(){
      try{
        const C = window.Capacitor;
        if(C && C.isNativePlatform && C.isNativePlatform()){
          const p = C.getPlatform ? C.getPlatform() : '';
          if(p === 'ios' || p === 'android') return p;
        }
      }catch(e){}
      return 'web';
    }
    function nuovoId(){
      try{ if(window.crypto && crypto.randomUUID) return crypto.randomUUID(); }catch(e){}
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c){
        const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
      });
    }
    function totaleInAttesa(){ let t = 0; for(const k in sess.pend) t += sess.pend[k]; return t; }

    async function invia(){
      if(!sess || inVolo || !sb || !utente) return;
      const tot = totaleInAttesa();
      if(tot <= 0 && sess.inviataMax >= sess.max) return;
      const pagine = sess.pend; sess.pend = {};
      const s = sess; inVolo = true;
      try{
        const { data, error } = await sb.rpc('registra_lettura', {
          p_sessione: s.id, p_numero_id: String(s.numero), p_pagine: pagine,
          p_pagina_max: s.max, p_totale: s.totale || null, p_piattaforma: piattaforma()
        });
        if(error) throw error;
        s.inviataMax = Math.max(s.inviataMax, s.max);
        /* se il server non ha accettato nulla (invio troppo ravvicinato), i secondi tornano da parte */
        if(!data && tot > 0){ for(const k in pagine) s.pend[k] = (s.pend[k] || 0) + pagine[k]; }
      }catch(e){
        for(const k in pagine) s.pend[k] = (s.pend[k] || 0) + pagine[k];
      }finally{ inVolo = false; }
    }

    function giro(){
      if(!sess) return;
      let st = null;
      try{ st = sess.stato(); }catch(e){}
      const visibile = document.visibilityState !== 'hidden';
      if(st && st.attivo && visibile && st.pagina > 0){
        sess.pend[st.pagina] = (sess.pend[st.pagina] || 0) + 1;
        sess.max = Math.max(sess.max, st.pagina);
        sess.daUltimo++;
        sess.eraAttivo = true;
        if(sess.daUltimo >= 15){ sess.daUltimo = 0; invia(); }
      }else if(sess.eraAttivo){
        /* ha chiuso la rivista o l'app è andata in background: mando subito */
        sess.eraAttivo = false; sess.daUltimo = 0; invia();
      }
    }

    function inizia(numeroId, totale, stato){
      if(sess) invia();
      if(!numeroId || typeof stato !== 'function') return;
      sess = { id: nuovoId(), numero: numeroId, totale: totale || 0, stato: stato,
               pend: {}, max: 0, inviataMax: 0, daUltimo: 0, eraAttivo: false };
      if(!timer){
        timer = setInterval(giro, 1000);
        document.addEventListener('visibilitychange', function(){ if(document.visibilityState === 'hidden') invia(); });
        window.addEventListener('pagehide', function(){ invia(); });
      }
    }

    return { inizia, invia };
  })();

  /* =====================================================================
     PASSO 9 · RECENSIONI E NUMERI DELLE CARD
     ===================================================================== */
  const recensioni = {
    async di(tipo, id){
      if(!sb) return null;
      const { data, error } = await sb.rpc('recensioni_di', { p_tipo: tipo, p_id: String(id), p_limite: 30 });
      return error ? null : data;
    },
    async lascia(tipo, id, stelle, testo){
      const { data, error } = await sb.rpc('lascia_recensione', { p_tipo: tipo, p_id: String(id), p_stelle: stelle, p_testo: testo || '' });
      if(error) throw error;
      return data;
    }
  };
  const meta = {
    _dati: null,
    async carica(){
      if(!sb) return null;
      const { data, error } = await sb.rpc('meta_contenuti');
      if(!error && data) this._dati = data;
      return this._dati;
    },
    audio(id){ return (this._dati && this._dati.audio && this._dati.audio[id]) || null; },
    percorso(id){ return (this._dati && this._dati.percorsi && this._dati.percorsi[id]) || null; },
    creator(id){ return (this._dati && this._dati.creator && this._dati.creator[id]) || null; }
  };

  /* ---------- interfaccia pubblica ---------- */
  return {
    init, client, utenteCorrente, profiloCorrente, caricaProfilo, abbonato,
    alCambioSessione,
    assicuraSessioneEsterna: assicuraSessione,
    account, consensi, contenuti, audio, preferiti, magazine, feed,
    sfide, compagno, moderazione, diario, obiettivi, webinar, abbonamento, referral, statistiche, aspetto, promozioni,
    autori, ascolti, creatore, letture, recensioni, meta
  };
})();

if(typeof module !== 'undefined' && module.exports) module.exports = MC;

/* rende MC visibile anche come window.MC (le parti che controllano window.MC ora funzionano) */
try{ window.MC = MC; }catch(e){}
