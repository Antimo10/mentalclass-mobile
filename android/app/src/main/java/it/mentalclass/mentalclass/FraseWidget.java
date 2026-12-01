package it.mentalclass.mentalclass;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.widget.RemoteViews;

/**
 * MentalClass · widget "Frase del giorno" (Android)
 * Legge la frase che l'app scrive con capacitor-widget-bridge (mc-widget.js)
 * nelle SharedPreferences del gruppo "group.it.mentalclass.mentalclass".
 * Toccandolo si apre l'app.
 */
public class FraseWidget extends AppWidgetProvider {

    static final String GRUPPO = "group.it.mentalclass.mentalclass"; // = APP_GROUP in mc-widget.js

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        SharedPreferences prefs = context.getSharedPreferences(GRUPPO, Context.MODE_PRIVATE);
        String frase = prefs.getString("frase_del_giorno", "Alleniamo la mente, un giorno alla volta.");
        String autore = prefs.getString("autore_del_giorno", "");

        Intent apri = new Intent(context, MainActivity.class);
        apri.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(context, 0, apri,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        for (int id : ids) {
            RemoteViews v = new RemoteViews(context.getPackageName(), R.layout.frase_widget);
            v.setTextViewText(R.id.widget_frase, frase);
            boolean conAutore = autore != null && !autore.isEmpty() && !"MentalClass".equals(autore);
            v.setTextViewText(R.id.widget_autore, conAutore ? "— " + autore : "");
            v.setOnClickPendingIntent(R.id.widget_radice, pi);
            manager.updateAppWidget(id, v);
        }
    }
}
