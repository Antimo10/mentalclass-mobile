package it.mentalclass.mentalclass;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import de.kisimedia.plugins.widgetbridgeplugin.WidgetBridgePlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        /* il widget della Home si aggiorna quando l'app scrive la frase del giorno */
        WidgetBridgePlugin.registeredWidgetProviders = new String[]{ "it.mentalclass.mentalclass.FraseWidget" };
        super.onCreate(savedInstanceState);
    }
}
