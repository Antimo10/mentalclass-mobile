package it.mentalclass.mentalclass;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * MentalClass · widget della Home (Android)
 * Funziona come il widget dell'iPhone: l'app scrive il programma completo
 * (stessi contenuti e stessi orari delle notifiche) nella chiave "frasi_widget";
 * il widget mostra la voce giusta per l'ora attuale e si ricorda di
 * ridisegnarsi all'orario della voce successiva, anche ad app chiusa.
 * Toccandolo si apre l'app su quel contenuto (mentalclass://frase?...).
 */
public class FraseWidget extends AppWidgetProvider {

    static final String GRUPPO = "group.it.mentalclass.mentalclass"; // = APP_GROUP in mc-widget.js
    static final String AZIONE_GIRO = "it.mentalclass.mentalclass.WIDGET_GIRO";

    /** una voce del programma */
    static class Voce {
        String testo = "Alleniamo la mente, un giorno alla volta.";
        String autore = "MentalClass";
        String tipo = "frase";
        String etichetta = "";
        String parola = "";
        String fonetica = "";
        long t = 0;
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (AZIONE_GIRO.equals(intent.getAction())) aggiornaTutti(context);
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        disegna(context, manager, ids);
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int id, Bundle opzioni) {
        disegna(context, manager, new int[]{ id });
    }

    static void aggiornaTutti(Context context) {
        AppWidgetManager m = AppWidgetManager.getInstance(context);
        int[] ids = m.getAppWidgetIds(new ComponentName(context, FraseWidget.class));
        if (ids != null && ids.length > 0) disegna(context, m, ids);
    }

    static void disegna(Context context, AppWidgetManager manager, int[] ids) {
        SharedPreferences prefs = context.getSharedPreferences(GRUPPO, Context.MODE_PRIVATE);
        long ora = System.currentTimeMillis() / 1000L;
        Voce adesso = new Voce();
        long prossima = 0;

        try {
            String json = prefs.getString("frasi_widget", null);
            if (json != null) {
                JSONArray lista = new JSONArray(json);
                Voce prima = null;
                for (int i = 0; i < lista.length(); i++) {
                    JSONObject o = lista.getJSONObject(i);
                    Voce v = new Voce();
                    v.testo = o.optString("q", v.testo);
                    v.autore = o.optString("a", "MentalClass");
                    v.tipo = o.optString("tipo", "frase");
                    v.etichetta = o.optString("k", "");
                    v.parola = o.optString("w", "");
                    v.fonetica = o.optString("f", "");
                    v.t = o.optLong("t", 0);
                    if (prima == null) prima = v;
                    if (v.t <= ora && (adesso.t == 0 || v.t >= adesso.t)) adesso = v;
                    if (v.t > ora && (prossima == 0 || v.t < prossima)) prossima = v.t;
                }
                if (adesso.t == 0 && prima != null && adesso.testo.equals(new Voce().testo)) adesso = prima;
            } else {
                adesso.testo = prefs.getString("frase_del_giorno", adesso.testo);
                adesso.autore = prefs.getString("autore_del_giorno", "");
            }
        } catch (Exception e) {
            adesso.testo = prefs.getString("frase_del_giorno", adesso.testo);
        }

        for (int id : ids) {
            RemoteViews v = new RemoteViews(context.getPackageName(), R.layout.frase_widget);
            boolean piccolo = false;
            try {
                Bundle op = manager.getAppWidgetOptions(id);
                int larg = op.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 180);
                piccolo = larg < 160;
            } catch (Exception ignored) {}

            v.setTextViewText(R.id.widget_etichetta, piccolo ? "MENTALCLASS" : etichetta(adesso));
            v.setTextViewText(R.id.widget_data, new SimpleDateFormat("d MMM", Locale.ITALIAN).format(new Date()).toUpperCase(Locale.ITALIAN));
            v.setViewVisibility(R.id.widget_data, piccolo ? View.GONE : View.VISIBLE);

            boolean parola = "dizionario".equals(adesso.tipo) && !adesso.parola.isEmpty();
            v.setViewVisibility(R.id.widget_parola, parola ? View.VISIBLE : View.GONE);
            v.setViewVisibility(R.id.widget_virgolette, parola || "oroscopo".equals(adesso.tipo) ? View.GONE : View.VISIBLE);
            if (parola) v.setTextViewText(R.id.widget_parola, adesso.parola + (adesso.fonetica.isEmpty() ? "" : "  /" + adesso.fonetica + "/"));

            v.setTextViewText(R.id.widget_frase, adesso.testo);
            float dim = adesso.testo.length() > 140 ? 13f : (adesso.testo.length() > 90 ? 14.5f : 16f);
            if (piccolo) dim -= 2f;
            v.setTextViewTextSize(R.id.widget_frase, TypedValue.COMPLEX_UNIT_SP, dim);
            v.setTextViewText(R.id.widget_autore, firma(adesso));

            v.setOnClickPendingIntent(R.id.widget_radice, apri(context, adesso, id));
            manager.updateAppWidget(id, v);
        }
        programma(context, prossima);
    }

    static String etichetta(Voce v) {
        if (!v.etichetta.isEmpty()) return v.etichetta.toUpperCase(Locale.ITALIAN);
        switch (v.tipo) {
            case "pensiero": return "PENSIERO DEL GIORNO";
            case "dizionario": return "DIZIONARIO IMPRENDITORIALE";
            case "oroscopo": return "OROSCOPO DEL MESE";
            default: return "FRASE DEL GIORNO";
        }
    }

    static String firma(Voce v) {
        if ("oroscopo".equals(v.tipo) || "dizionario".equals(v.tipo) || "pensiero".equals(v.tipo)) return "mentalclass.it";
        return (v.autore != null && !v.autore.isEmpty() && !"MentalClass".equals(v.autore)) ? "— " + v.autore : "mentalclass.it";
    }

    /** tocco: apre l'app proprio su questo contenuto, come su iPhone */
    static PendingIntent apri(Context context, Voce v, int id) {
        Uri.Builder u = new Uri.Builder().scheme("mentalclass").authority("frase").appendQueryParameter("t", v.testo);
        if (v.autore != null && !v.autore.isEmpty()) u.appendQueryParameter("a", v.autore);
        if (!"frase".equals(v.tipo)) u.appendQueryParameter("tp", v.tipo);
        if (!v.parola.isEmpty()) u.appendQueryParameter("w", v.parola);
        if (!v.fonetica.isEmpty()) u.appendQueryParameter("f", v.fonetica);
        Intent i = new Intent(Intent.ACTION_VIEW, u.build(), context, MainActivity.class);
        i.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(context, id, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** sveglia (non esatta, senza permessi speciali) all'orario della prossima voce */
    static void programma(Context context, long prossimaSec) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        Intent i = new Intent(context, FraseWidget.class).setAction(AZIONE_GIRO);
        PendingIntent pi = PendingIntent.getBroadcast(context, 7100, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        am.cancel(pi);
        if (prossimaSec <= 0) return;
        long quando = prossimaSec * 1000L + 2000L;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) am.setAndAllowWhileIdle(AlarmManager.RTC, quando, pi);
        else am.set(AlarmManager.RTC, quando, pi);
    }

    @Override
    public void onDisabled(Context context) {
        programma(context, 0);
    }
}
