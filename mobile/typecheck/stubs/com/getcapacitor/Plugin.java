package com.getcapacitor;
import android.content.Context;
public class Plugin {
    public void load() {}
    public Context getContext() { return null; }
    public Bridge getBridge() { return null; }
    protected void requestPermissionForAlias(String alias, PluginCall call, String callbackName) {}
}
