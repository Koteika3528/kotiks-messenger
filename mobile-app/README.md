# Android app

A Capacitor wrapper: a screen with a list of server addresses, and the web client inside. Changes to the site do not require a new APK.

```
npm install
npx cap add android
npx capacitor-assets generate --android
npx cap sync android
npx cap open android
```

Then in Android Studio: Build, Build APK(s). Node.js 18+ and Android Studio are needed.

If the server works over plain `http://`, add `android:usesCleartextTraffic="true"` to the `<application>` tag in `android/app/src/main/AndroidManifest.xml`, otherwise Android blocks the connection.

Addresses can be built in through `BUILTIN_SERVERS` in `www/launcher.js`. The rest come from `GET /servers` of any server the app can reach; the list is edited in the admin panel.

## Push notifications

They are optional and work through Firebase Cloud Messaging.

1. Create a project in the Firebase console and add an Android app with the package name from `capacitor.config.json`.
2. Put `google-services.json` into `android/app/` and rebuild the APK.
3. In the project settings create a service account key and save it on the server as `firebase-service-account.json` next to `run.py`.
4. Start the server with `FCM_PROJECT_ID` set to the project id.
