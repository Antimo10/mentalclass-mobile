package it.mentalclass.mentalclass;

import android.os.Bundle;
import android.webkit.WebSettings;
import com.getcapacitor.BridgeActivity;
import de.kisimedia.plugins.widgetbridgeplugin.WidgetBridgePlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        /* il widget della Home si aggiorna quando l'app scrive la frase del giorno */
        WidgetBridgePlugin.registeredWidgetProviders = new String[]{ "it.mentalclass.mentalclass.FraseWidget" };
        super.onCreate(savedInstanceState);
        /* Android: la dimensione del testo di sistema non deve ingrandire l'app
           (su molti telefoni è impostata più grande e rompe le schermate).
           Le misure restano quelle progettate, come su iPhone. */
        try {
            WebSettings s = getBridge().getWebView().getSettings();
            s.setTextZoom(100);
        } catch (Exception ignored) {}
    }

    @Override
    public void onResume() {
        super.onResume();
        /* al ritorno nell'app il widget si ridisegna con la voce dell'ora */
        try { FraseWidget.aggiornaTutti(this); } catch (Exception ignored) {}
    }
}
