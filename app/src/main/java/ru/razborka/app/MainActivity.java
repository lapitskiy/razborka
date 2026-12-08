package ru.razborka.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.util.Arrays;
import java.util.UUID;

public class MainActivity extends Activity {
    private static final int BG = Color.rgb(247, 247, 245);
    private static final int INK = Color.rgb(31, 35, 33);
    private static final int MUTED = Color.rgb(126, 133, 127);
    private static final int LINE = Color.rgb(231, 234, 229);
    private static final int ORANGE = Color.rgb(241, 102, 53);
    private static final int GREEN = Color.rgb(39, 79, 57);
    private static final int PHOTO_REQUEST_BASE = 100;
    private static final int MARK_REQUEST_BASE = 200;
    private static final String[] PHOTO_TITLES = {
            "Добавить фото спереди", "Добавить фото сзади",
            "Добавить фото слева", "Добавить фото справа",
            "Добавить фото снизу", "Добавить фото сверху",
            "Фото маркировки", "Дополнительное фото 1",
            "Дополнительное фото 2", "Дополнительное фото 3",
            "Дополнительное фото 4"
    };
    private final Uri[] photos = new Uri[PHOTO_TITLES.length];
    private final Uri[] markedPhotos = new Uri[PHOTO_TITLES.length];
    private final String[] photoMarks = new String[PHOTO_TITLES.length];
    private final LinearLayout[] photoCards = new LinearLayout[PHOTO_TITLES.length];
    private TextView photoCount;
    private LinearLayout root;
    private LinearLayout content;
    private LinearLayout navigation;
    private ScrollView productPage;
    private EditText titleField;
    private EditText carField;
    private EditText priceField;
    private EditText descriptionField;
    private int currentPage;
    private SharedPreferences preferences;
    private TextView sendButton;
    private boolean sending;
    private boolean locked;
    private boolean signingIn;
    private DeviceToken deviceToken;
    private String accessToken;
    private String submissionId = UUID.randomUUID().toString();
    private String submissionSnapshot = "";

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        preferences = getSharedPreferences("settings", MODE_PRIVATE);
        deviceToken = new DeviceToken(this);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BG);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(0, insets.getSystemWindowInsetTop(), 0, insets.getSystemWindowInsetBottom());
            return insets.consumeSystemWindowInsets();
        });
        setContentView(root);

        content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        root.addView(content, new LinearLayout.LayoutParams(-1, 0, 1));
        navigation = new LinearLayout(this);
        navigation.setBackgroundColor(Color.WHITE);
        root.addView(navigation, new LinearLayout.LayoutParams(-1, dp(72)));

        if (state != null) {
            submissionId = state.getString("submission_id", submissionId);
            submissionSnapshot = state.getString("submission_snapshot", "");
            for (int i = 0; i < photos.length; i++) {
                String uri = state.getString("photo_" + i);
                if (uri != null) photos[i] = Uri.parse(uri);
                String marked = state.getString("marked_" + i);
                if (marked != null) markedPhotos[i] = Uri.parse(marked);
                photoMarks[i] = state.getString("marks_" + i);
            }
        }
        productPage = createProductPage();
        if (state != null) {
            titleField.setText(state.getString("title", ""));
            carField.setText(state.getString("car", ""));
            priceField.setText(state.getString("price", ""));
            descriptionField.setText(state.getString("description", ""));
        }
        showPage(state == null ? 0 : state.getInt("page", 0));
    }

    @Override
    protected void onStart() {
        super.onStart();
        long backgroundElapsed = preferences.getLong("auth_background_elapsed", -1);
        long backgroundWall = preferences.getLong("auth_background_wall", -1);
        preferences.edit().remove("auth_background_elapsed").remove("auth_background_wall").apply();
        try {
            accessToken = deviceToken.read();
        } catch (Exception e) {
            accessToken = null;
        }
        if (accessToken != null && LockTimeout.isWithinTimeout(
                backgroundElapsed, backgroundWall, SystemClock.elapsedRealtime(), System.currentTimeMillis(),
                preferences.getInt("auth_timeout_minutes", LockTimeout.DEFAULT_MINUTES))) {
            if (locked) unlock();
        } else if (accessToken != null && preferences.contains("pin_hash")) showPinLock();
        else showPasswordLogin();
        }

        @Override
        protected void onStop() {
        super.onStop();
        if (!locked && accessToken != null) {
            preferences.edit().putLong("auth_background_elapsed", SystemClock.elapsedRealtime())
                    .putLong("auth_background_wall", System.currentTimeMillis()).commit();
        } else {
            preferences.edit().remove("auth_background_elapsed").remove("auth_background_wall").commit();
            }
            }

            @Override
            public void onBackPressed() {
        if (locked) moveTaskToBack(true);
        else super.onBackPressed();
    }

    private EditText pinInput(LinearLayout parent, String label) {
        EditText input = field(parent, label, "От 4 до 8 цифр", InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD, false);
        input.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(8)});
        input.setSaveEnabled(false);
        return input;
    }

    private void unlock() {
        locked = false;
        navigation.setVisibility(View.VISIBLE);
        showPage(currentPage);
    }

    private void showPasswordLogin() {
        locked = true;
        navigation.setVisibility(View.GONE);
        content.removeAllViews();
        if (productPage.getParent() != null) ((LinearLayout) productPage.getParent()).removeView(productPage);
        LinearLayout page = page();
        page.addView(topBar("ВХОД"));
        addTop(page, text("Вход в приложение", 29, INK, true), 25);
        addTop(page, text("Введите данные администратора. После входа можно установить ПИН-код в настройках.", 15, MUTED, false), 8);
        EditText server = field(page, "Адрес сайта", "https://detalgarage.ru", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, false);
        server.setText(preferences.getString("server", "https://detalgarage.ru"));
        EditText username = field(page, "Логин", "Логин администратора", InputType.TYPE_CLASS_TEXT, false);
        username.setText(preferences.getString("username", ""));
        EditText password = field(page, "Пароль", "Пароль администратора", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, false);
        password.setSaveEnabled(false);
        TextView enter = text("Войти", 16, Color.WHITE, true);
        enter.setGravity(Gravity.CENTER);
        enter.setPadding(0, dp(16), 0, dp(16));
        enter.setBackground(shape(ORANGE, 14, 0));
        enter.setOnClickListener(v -> {
            if (signingIn) return;
            String base = server.getText().toString().trim();
            String user = username.getText().toString().trim();
            String pass = password.getText().toString();
            if (base.isEmpty() || user.isEmpty() || pass.isEmpty()) {
                Toast.makeText(this, "Введите адрес, логин и пароль", Toast.LENGTH_SHORT).show();
                return;
            }
            signingIn = true;
            enter.setEnabled(false);
            new Thread(() -> {
                String token = null;
                String error = null;
                try {
                    token = DraftSender.register(base, user, pass);
                    deviceToken.save(token);
                } catch (Exception e) {
                    error = e instanceof java.io.IOException && e.getMessage() != null
                            ? e.getMessage() : "Не удалось выполнить вход. Проверьте соединение.";
                }
                String result = token;
                String message = error;
                runOnUiThread(() -> {
                    signingIn = false;
                    enter.setEnabled(true);
                    password.setText("");
                    if (message != null) {
                        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
                        return;
                    }
                    accessToken = result;
                    preferences.edit().putString("server", base).putString("username", user).apply();
                    unlock();
                });
            }).start();
        });
        addTop(page, enter, 24);
        content.addView(scroll(page));
    }

    private void showPinLock() {
        locked = true;
        navigation.setVisibility(View.GONE);
        content.removeAllViews();
        if (productPage.getParent() != null) ((LinearLayout) productPage.getParent()).removeView(productPage);
        LinearLayout page = page();
        page.addView(topBar("ВХОД"));
        addTop(page, text("Введите ПИН-код", 29, INK, true), 25);
        addTop(page, text("ПИН-код защищает доступ к приложению на этом устройстве.", 15, MUTED, false), 8);
        EditText pin = pinInput(page, "ПИН-код");
        TextView enter = text("Войти", 16, Color.WHITE, true);
        enter.setGravity(Gravity.CENTER);
        enter.setPadding(0, dp(16), 0, dp(16));
        enter.setBackground(shape(ORANGE, 14, 0));
        enter.setOnClickListener(v -> {
            long remaining = preferences.getLong("pin_locked_until", 0) - System.currentTimeMillis();
            if (remaining > 0) {
                Toast.makeText(this, "Повторите попытку через " + ((remaining + 999) / 1000) + " сек.", Toast.LENGTH_LONG).show();
                return;
            }
            if (PinCode.verify(pin.getText().toString(), preferences.getString("pin_hash", null))) {
                preferences.edit().remove("pin_failures").remove("pin_locked_until").apply();
                unlock();
            } else {
                int failures = preferences.getInt("pin_failures", 0) + 1;
                SharedPreferences.Editor edit = preferences.edit();
                if (failures >= 5) {
                    edit.putInt("pin_failures", 0).putLong("pin_locked_until", System.currentTimeMillis() + 30000);
                    Toast.makeText(this, "Слишком много попыток. Повторите через 30 секунд.", Toast.LENGTH_LONG).show();
                } else {
                    edit.putInt("pin_failures", failures);
                    Toast.makeText(this, "Неверный ПИН-код", Toast.LENGTH_SHORT).show();
                }
                edit.apply();
                pin.setText("");
            }
        });
        addTop(page, enter, 24);
        content.addView(scroll(page));
    }

    private void editPin() {
        boolean configured = preferences.contains("pin_hash");
        LinearLayout form = page();
        EditText current = configured ? pinInput(form, "Текущий ПИН-код") : null;
        EditText pin = pinInput(form, "Новый ПИН-код");
        EditText confirmation = pinInput(form, "Повторите ПИН-код");
        android.app.AlertDialog dialog = new android.app.AlertDialog.Builder(this)
                .setTitle(configured ? "Изменить ПИН-код" : "Установить ПИН-код")
                .setView(scroll(form)).setNegativeButton("Отмена", null)
                .setPositiveButton("Сохранить", null)
                .setNeutralButton(configured ? "Отключить" : null, null).create();
        dialog.setOnShowListener(ignored -> {
            dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
                if (configured && !PinCode.verify(current.getText().toString(), preferences.getString("pin_hash", null))) {
                    current.setError("Неверный ПИН-код");
                    return;
                }
                String value = pin.getText().toString();
                if (!PinCode.valid(value)) {
                    pin.setError("Введите от 4 до 8 цифр");
                    return;
                }
                if (!value.equals(confirmation.getText().toString())) {
                    confirmation.setError("ПИН-коды не совпадают");
                    return;
                }
                preferences.edit().putString("pin_hash", PinCode.create(value)).remove("pin_failures").remove("pin_locked_until").apply();
                dialog.dismiss();
                showPage(2);
                Toast.makeText(this, "ПИН-код сохранён", Toast.LENGTH_SHORT).show();
            });
            if (configured) dialog.getButton(android.app.AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v -> {
                if (!PinCode.verify(current.getText().toString(), preferences.getString("pin_hash", null))) {
                    current.setError("Неверный ПИН-код");
                    return;
                }
                preferences.edit().remove("pin_hash").remove("pin_failures").remove("pin_locked_until").apply();
                dialog.dismiss();
                showPage(2);
                Toast.makeText(this, "ПИН-код отключён", Toast.LENGTH_SHORT).show();
            });
        });
        dialog.show();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString("submission_id", submissionId);
        out.putString("submission_snapshot", submissionSnapshot);
        out.putString("title", titleField.getText().toString());
        out.putString("car", carField.getText().toString());
        out.putString("price", priceField.getText().toString());
        out.putString("description", descriptionField.getText().toString());
        for (int i = 0; i < photos.length; i++) {
            if (photos[i] != null) out.putString("photo_" + i, photos[i].toString());
            if (markedPhotos[i] != null) out.putString("marked_" + i, markedPhotos[i].toString());
            out.putString("marks_" + i, photoMarks[i]);
        }
        out.putInt("page", currentPage);
    }

    private void showPage(int page) {
        currentPage = page;
        View focused = getCurrentFocus();
        if (focused != null) {
            ((InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(focused.getWindowToken(), 0);
            focused.clearFocus();
        }
        content.removeAllViews();
        if (productPage.getParent() != null) ((LinearLayout) productPage.getParent()).removeView(productPage);
        content.addView(page == 0 ? productPage : page == 1 ? createDraftsPage() : createSettingsPage());
        renderNavigation();
    }

    private ScrollView createProductPage() {
        LinearLayout page = page();
        page.addView(topBar("НОВАЯ КАРТОЧКА"));

        LinearLayout heading = vertical();
        heading.setPadding(0, dp(25), 0, dp(24));
        heading.addView(text("Добавить запчасть", 29, INK, true));
        TextView subtitle = text("Заполните информацию о товаре\nи добавьте материалы", 15, MUTED, false);
        subtitle.setLineSpacing(dp(4), 1f);
        addTop(heading, subtitle, 8);
        page.addView(heading);

        LinearLayout mediaHeader = horizontal();
        mediaHeader.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout mediaTitle = vertical();
        mediaTitle.addView(text("Фото и видео", 19, INK, true));
        addTop(mediaTitle, text("Покажите товар со всех сторон", 13, MUTED, false), 4);
        mediaHeader.addView(mediaTitle, new LinearLayout.LayoutParams(0, -2, 1));
        photoCount = text("", 12, GREEN, true);
        photoCount.setPadding(dp(10), dp(6), dp(10), dp(6));
        photoCount.setBackground(shape(Color.rgb(232, 239, 231), 20, 0));
        mediaHeader.addView(photoCount);
        page.addView(mediaHeader);

        for (int i = 0; i < PHOTO_TITLES.length; i += 2) {
            LinearLayout row = horizontal();
            for (int j = i; j < Math.min(i + 2, PHOTO_TITLES.length); j++) {
                final int index = j;
                String hint = j == 6 ? "Бирка или номер детали" : "Одно фото";
                LinearLayout card = mediaCard("＋", PHOTO_TITLES[j], hint, true);
                card.setOnClickListener(v -> choosePhoto(index));
                photoCards[j] = card;
                LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, dp(142), 1);
                if (j == i) params.rightMargin = dp(6);
                else params.leftMargin = dp(6);
                row.addView(card, params);
                updatePhotoCard(j);
            }
            if (i + 1 == PHOTO_TITLES.length) {
                LinearLayout.LayoutParams videoParams = new LinearLayout.LayoutParams(0, dp(142), 1);
                videoParams.leftMargin = dp(6);
                row.addView(mediaCard("▷", "Снять видео", "Обзор детали", false), videoParams);
            }
            addTop(page, row, i == 0 ? 16 : 12);
            }
        updatePhotoCount();

        LinearLayout tip = horizontal();
        tip.setTag("tip");
        tip.setVisibility(preferences.getBoolean("tips", true) ? View.VISIBLE : View.GONE);
        tip.setGravity(Gravity.CENTER_VERTICAL);
        tip.setPadding(dp(14), dp(13), dp(14), dp(13));
        tip.setBackground(shape(Color.rgb(238, 242, 235), 12, 0));
        TextView tipIcon = text("✦", 19, GREEN, true);
        tip.addView(tipIcon);
        TextView tipText = text("Хорошие фото помогают продать быстрее", 12, GREEN, false);
        LinearLayout.LayoutParams tipParams = new LinearLayout.LayoutParams(0, -2, 1);
        tipParams.leftMargin = dp(10);
        tip.addView(tipText, tipParams);
        addTop(page, tip, 12);

        TextView section = text("Информация о товаре", 19, INK, true);
        addTop(page, section, 30);
        titleField = field(page, "Название запчасти", "Например, передняя фара", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES, false);
        carField = field(page, "Марка и модель автомобиля", "Например, Toyota Camry", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS, false);
        priceField = field(page, "Цена, ₽", "0", InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL, false);
        descriptionField = field(page, "Описание", "Состояние, особенности и другие детали", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES | InputType.TYPE_TEXT_FLAG_MULTI_LINE, true);

        TextView send = text("Отправить товар   →", 16, Color.WHITE, true);
        sendButton = send;
        send.setGravity(Gravity.CENTER);
        send.setBackground(shape(ORANGE, 14, 0));
        send.setOnClickListener(v -> sendDraft());
        LinearLayout.LayoutParams sendParams = new LinearLayout.LayoutParams(-1, dp(56));
        sendParams.topMargin = dp(24);
        page.addView(send, sendParams);
        TextView note = text("Товар сохранится на сервере как черновик", 12, MUTED, false);
        note.setGravity(Gravity.CENTER);
        addTop(page, note, 12);
        return scroll(page);
    }

    private void sendDraft() {
        if (sending) return;
        String title = titleField.getText().toString();
        String car = carField.getText().toString();
        String price = priceField.getText().toString();
        String description = descriptionField.getText().toString();
        String server = preferences.getString("server", "");
        String token = accessToken;
        if (server.isEmpty() || token == null) {
            showPasswordLogin();
            return;
        }
                    sending = true;
                    sendButton.setEnabled(false);
                    sendButton.setText("Отправка…");
                    Uri[] selected = photos.clone();
                    Uri[] selectedMarked = markedPhotos.clone();
                    String snapshot = title + "\0" + car + "\0" + price + "\0" + description + "\0" + Arrays.toString(selected) + "\0" + Arrays.toString(selectedMarked);
                    if (!snapshot.equals(submissionSnapshot)) {
                        submissionId = UUID.randomUUID().toString();
                        submissionSnapshot = snapshot;
                    }
                    String id = submissionId;
                    new Thread(() -> {
                        String error = null;
                        try {
                            DraftSender.send(getContentResolver(), server, token, id, title, car, price, description, selected, selectedMarked);
                        } catch (Exception e) {
                            if (e instanceof java.net.MalformedURLException) {
                                error = "Укажите полный адрес сервера, начиная с https://";
                            } else if (e instanceof java.net.UnknownHostException) {
                                error = "Не удалось найти сервер. Проверьте адрес и интернет.";
                            } else if (e instanceof javax.net.ssl.SSLException) {
                                error = "Не удалось проверить защищённое соединение с сервером.";
                            } else if (e instanceof java.net.SocketTimeoutException) {
                                error = "Сервер не ответил вовремя. Проверьте интернет и повторите отправку.";
                            } else if (e instanceof java.io.IOException && e.getMessage() != null
                                    && (e.getMessage().startsWith("Укажите") || e.getMessage().startsWith("Не удалось") || e.getMessage().startsWith("Сервер"))) {
                                error = e.getMessage();
                            } else {
                                error = "Не удалось отправить товар. Повторите попытку.";
                            }
                        }
                        String result = error;
                        runOnUiThread(() -> {
                            sending = false;
                            sendButton.setEnabled(true);
                            sendButton.setText("Отправить товар   →");
                            if (result != null) {
                                new android.app.AlertDialog.Builder(this).setTitle("Ошибка отправки")
                                        .setMessage(result).setPositiveButton("Понятно", null).show();
                            } else {
                                submissionId = UUID.randomUUID().toString();
                                submissionSnapshot = "";
                                if (title.equals(titleField.getText().toString())
                                        && car.equals(carField.getText().toString())
                                        && price.equals(priceField.getText().toString())
                                        && description.equals(descriptionField.getText().toString())
                                        && Arrays.equals(selected, photos) && Arrays.equals(selectedMarked, markedPhotos)) {
                                    titleField.setText(""); carField.setText(""); priceField.setText(""); descriptionField.setText("");
                                    for (int i = 0; i < photos.length; i++) { photos[i] = null; markedPhotos[i] = null; photoMarks[i] = null; updatePhotoCard(i); }
                                    updatePhotoCount();
                                }
                                Toast.makeText(this, "Черновик сохранён на сервере", Toast.LENGTH_LONG).show();
                            }
                        });
                    }).start();
                    }

                    private ScrollView createDraftsPage() {
        LinearLayout page = page();
        page.addView(topBar("МОИ ТОВАРЫ"));
        TextView title = text("Черновики", 29, INK, true);
        addTop(page, title, 25);
        TextView subtitle = text("Ваши карточки товаров", 15, MUTED, false);
        addTop(page, subtitle, 8);
        LinearLayout empty = vertical();
        empty.setGravity(Gravity.CENTER);
        empty.setPadding(dp(24), dp(48), dp(24), dp(48));
        empty.setBackground(shape(Color.WHITE, 18, LINE));
        TextView icon = text("▤", 34, GREEN, true);
        icon.setGravity(Gravity.CENTER);
        empty.addView(icon);
        TextView emptyTitle = text("Здесь пока пусто", 19, INK, true);
        emptyTitle.setGravity(Gravity.CENTER);
        addTop(empty, emptyTitle, 16);
        TextView hint = text("Отправленные товары доступны\nв админке сайта", 14, MUTED, false);
        hint.setGravity(Gravity.CENTER);
        hint.setLineSpacing(dp(4), 1f);
        addTop(empty, hint, 8);
        TextView action = text("Создать карточку  →", 14, ORANGE, true);
        action.setGravity(Gravity.CENTER);
        action.setOnClickListener(v -> showPage(0));
        addTop(empty, action, 24);
        addTop(page, empty, 28);
        return scroll(page);
    }

    private ScrollView createSettingsPage() {
        LinearLayout page = page();
        page.addView(topBar("ПРИЛОЖЕНИЕ"));
        addTop(page, text("Настройки", 29, INK, true), 25);
        addTop(page, text("Всё важное в одном месте", 15, MUTED, false), 8);
        TextView label = text("О ПРИЛОЖЕНИИ", 11, MUTED, true);
        addTop(page, label, 32);
        LinearLayout card = vertical();
        card.setBackground(shape(Color.WHITE, 16, LINE));
        card.setPadding(dp(16), dp(4), dp(16), dp(4));
        card.addView(settingsRow("Название", "Разборка"));
        View divider = new View(this);
        divider.setBackgroundColor(LINE);
        card.addView(divider, new LinearLayout.LayoutParams(-1, dp(1)));
        card.addView(settingsRow("Версия", "1.0"));
        addTop(page, card, 12);

        TextView connectionLabel = text("ПОДКЛЮЧЕНИЕ", 11, MUTED, true);
        addTop(page, connectionLabel, 28);
        LinearLayout connection = vertical();
        connection.setPadding(dp(16), dp(16), dp(16), dp(16));
        connection.setBackground(shape(Color.WHITE, 16, LINE));
        LinearLayout connectionHeading = horizontal();
        connectionHeading.setGravity(Gravity.CENTER_VERTICAL);
        TextView connectionTitle = text("Сервер", 15, INK, true);
        connectionHeading.addView(connectionTitle, new LinearLayout.LayoutParams(0, -2, 1));
        TextView status = text("НАСТРОЙКА", 10, ORANGE, true);
        status.setPadding(dp(9), dp(6), dp(9), dp(6));
        status.setBackground(shape(Color.rgb(255, 240, 233), 20, 0));
        connectionHeading.addView(status);
        connection.addView(connectionHeading);
        addTop(connection, text(preferences.getString("server", "") + " · " + preferences.getString("username", ""), 13, MUTED, false), 8);
        TextView logout = text("Выйти из учётной записи", 14, ORANGE, true);
        logout.setPadding(0, dp(18), 0, dp(8));
        logout.setOnClickListener(v -> {
            if (sending || signingIn) return;
            signingIn = true;
            logout.setEnabled(false);
            String token = accessToken;
            String base = preferences.getString("server", "");
            new Thread(() -> {
                String error = null;
                try {
                    DraftSender.revoke(base, token);
                } catch (Exception e) {
                    error = "Не удалось выйти. Проверьте соединение и повторите попытку.";
                }
                String message = error;
                runOnUiThread(() -> {
                    signingIn = false;
                    logout.setEnabled(true);
                    if (message != null) {
                        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
                        return;
                    }
                    deviceToken.clear();
                    accessToken = null;
                    preferences.edit().remove("pin_hash").remove("pin_failures").remove("pin_locked_until").apply();
                    showPasswordLogin();
                });
            }).start();
        });
        connection.addView(logout);
        addTop(page, connection, 12);

        TextView securityLabel = text("БЕЗОПАСНОСТЬ", 11, MUTED, true);
        addTop(page, securityLabel, 28);
        LinearLayout security = vertical();
        security.setPadding(dp(16), dp(16), dp(16), dp(16));
        security.setBackground(shape(Color.WHITE, 16, LINE));
        security.addView(text("ПИН-код приложения", 15, INK, true));
        addTop(security, text("ПИН-код действует только на этом устройстве. Если забыли ПИН-код, потребуется очистить данные приложения.", 13, MUTED, false), 8);
        TextView pinAction = text(preferences.contains("pin_hash") ? "Изменить или отключить ПИН-код" : "Установить ПИН-код", 14, ORANGE, true);
        pinAction.setPadding(0, dp(18), 0, dp(8));
        pinAction.setOnClickListener(v -> editPin());
        security.addView(pinAction);
        int timeout = preferences.getInt("auth_timeout_minutes", LockTimeout.DEFAULT_MINUTES);
        TextView timeoutAction = text("Повторный вход: " + LockTimeout.label(timeout), 14, ORANGE, true);
        timeoutAction.setPadding(0, dp(12), 0, dp(8));
        timeoutAction.setOnClickListener(v -> {
            String[] labels = new String[LockTimeout.MINUTES.length];
            int selected = 0;
            for (int i = 0; i < labels.length; i++) {
                labels[i] = LockTimeout.label(LockTimeout.MINUTES[i]);
                if (LockTimeout.MINUTES[i] == timeout) selected = i;
            }
            new android.app.AlertDialog.Builder(this).setTitle("Повторный вход после отсутствия")
                    .setSingleChoiceItems(labels, selected, (dialog, which) -> {
                        preferences.edit().putInt("auth_timeout_minutes", LockTimeout.MINUTES[which]).apply();
                        dialog.dismiss();
                        showPage(2);
                    }).setNegativeButton("Отмена", null).show();
        });
        security.addView(timeoutAction);
        addTop(security, text("Таймаут действует после выхода с экрана приложения, в том числе при работе с фотографиями.", 12, MUTED, false), 4);
        addTop(page, security, 12);

        TextView preferencesLabel = text("ПРЕДПОЧТЕНИЯ", 11, MUTED, true);
        addTop(page, preferencesLabel, 28);
        LinearLayout preferenceCard = horizontal();
        preferenceCard.setGravity(Gravity.CENTER_VERTICAL);
        preferenceCard.setPadding(dp(16), dp(12), dp(12), dp(12));
        preferenceCard.setBackground(shape(Color.WHITE, 16, LINE));
        LinearLayout prefText = vertical();
        prefText.addView(text("Подсказки", 15, INK, true));
        addTop(prefText, text("Показывать советы в карточке", 12, MUTED, false), 5);
        preferenceCard.addView(prefText, new LinearLayout.LayoutParams(0, -2, 1));
        Switch tips = new Switch(this);
        tips.setContentDescription("Показывать подсказки в карточке товара");
        tips.setChecked(preferences.getBoolean("tips", true));
        tips.setOnCheckedChangeListener((button, checked) -> {
            preferences.edit().putBoolean("tips", checked).apply();
            View tip = productPage.findViewWithTag("tip");
            if (tip != null) tip.setVisibility(checked ? View.VISIBLE : View.GONE);
        });
        preferenceCard.addView(tips);
        addTop(page, preferenceCard, 12);
        return scroll(page);
    }

    private LinearLayout settingsRow(String name, String value) {
        LinearLayout row = horizontal();
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(17), 0, dp(17));
        TextView left = text(name, 15, INK, false);
        row.addView(left, new LinearLayout.LayoutParams(0, -2, 1));
        row.addView(text(value, 14, MUTED, false));
        return row;
    }

    private LinearLayout topBar(String label) {
        LinearLayout bar = horizontal();
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(0, dp(18), 0, dp(4));
        TextView mark = text("R", 19, Color.WHITE, true);
        mark.setGravity(Gravity.CENTER);
        mark.setBackground(shape(GREEN, 10, 0));
        bar.addView(mark, new LinearLayout.LayoutParams(dp(38), dp(38)));
        LinearLayout brand = vertical();
        TextView name = text("РАЗБОРКА", 13, INK, true);
        name.setLetterSpacing(0.08f);
        brand.addView(name);
        TextView sub = text("ПАНЕЛЬ ПРОДАВЦА", 9, MUTED, true);
        sub.setLetterSpacing(0.08f);
        addTop(brand, sub, 2);
        LinearLayout.LayoutParams brandParams = new LinearLayout.LayoutParams(0, -2, 1);
        brandParams.leftMargin = dp(10);
        bar.addView(brand, brandParams);
        TextView badge = text(label, 9, GREEN, true);
        badge.setPadding(dp(9), dp(7), dp(9), dp(7));
        badge.setBackground(shape(Color.rgb(232, 239, 231), 20, 0));
        bar.addView(badge);
        return bar;
    }

    private LinearLayout mediaCard(String symbol, String title, String subtitle, boolean primary) {
        LinearLayout card = vertical();
        card.setGravity(Gravity.CENTER);
        card.setPadding(dp(8), dp(10), dp(8), dp(10));
        card.setBackground(shape(primary ? Color.rgb(255, 248, 244) : Color.WHITE, 16, primary ? Color.rgb(248, 210, 194) : LINE));
        TextView icon = text(symbol, 26, primary ? ORANGE : GREEN, false);
        icon.setGravity(Gravity.CENTER);
        icon.setBackground(shape(primary ? Color.rgb(255, 233, 222) : Color.rgb(237, 242, 235), 14, 0));
        card.addView(icon, new LinearLayout.LayoutParams(dp(48), dp(48)));
        TextView name = text(title, 14, INK, true);
        name.setGravity(Gravity.CENTER);
        addTop(card, name, 10);
        TextView hint = text(subtitle, 12, MUTED, false);
        hint.setGravity(Gravity.CENTER);
        addTop(card, hint, 4);
        card.setContentDescription(title + ". Будет доступно позже");
        card.setOnClickListener(v -> comingSoon(primary ? "Добавление фото" : "Запись видео"));
        return card;
    }

    private void choosePhoto(int index) {
        Intent intent = new Intent(this, PhotoActivity.class);
        intent.putExtra("title", PHOTO_TITLES[index]);
        startActivityForResult(intent, PHOTO_REQUEST_BASE + index);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (resultCode != RESULT_OK || data == null) return;
        int markIndex = requestCode - MARK_REQUEST_BASE;
        if (markIndex >= 0 && markIndex < photos.length) {
            String path = data.getStringExtra("marked_path");
            markedPhotos[markIndex] = path == null ? null : Uri.fromFile(new File(path));
            photoMarks[markIndex] = data.getStringExtra("marks");
            updatePhotoCard(markIndex);
            return;
        }
        int index = requestCode - PHOTO_REQUEST_BASE;
        if (index < 0 || index >= photos.length) return;
        String path = data.getStringExtra("photo_path");
        Uri uri = path != null ? Uri.fromFile(new File(path)) : data.getData();
        if (uri == null) return;
        if (photos[index] != null && !photos[index].equals(uri)) {
            boolean usedElsewhere = false;
            for (int i = 0; i < photos.length; i++) {
                if (i != index && photos[index].equals(photos[i])) usedElsewhere = true;
            }
            if (!usedElsewhere) {
                if ("file".equals(photos[index].getScheme())) {
                    new File(photos[index].getPath()).delete();
                } else {
                    getContentResolver().releasePersistableUriPermission(photos[index], Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
            }
        }
        if (!uri.equals(photos[index])) { markedPhotos[index] = null; photoMarks[index] = null; }
        photos[index] = uri;
        updatePhotoCard(index);
        updatePhotoCount();
    }

    private void updatePhotoCard(int index) {
        LinearLayout card = photoCards[index];
        card.removeAllViews();
        if (photos[index] != null) {
            ImageView preview = new ImageView(this);
            preview.setImageURI(photos[index]);
            preview.setScaleType(ImageView.ScaleType.CENTER_CROP);
            card.addView(preview, new LinearLayout.LayoutParams(dp(48), dp(48)));
            TextView title = text(PHOTO_TITLES[index], 12, INK, true);
            title.setGravity(Gravity.CENTER);
            addTop(card, title, 4);
            TextView mark = text(markedPhotos[index] == null ? "✎ Отметить дефект" : "✎ Изменить отметки", 12, ORANGE, true);
            mark.setGravity(Gravity.CENTER);
            mark.setPadding(dp(8), dp(6), dp(8), dp(6));
            mark.setOnClickListener(v -> {
                Intent intent = new Intent(this, MarkPhotoActivity.class);
                intent.putExtra("photo", photos[index].toString());
                intent.putExtra("marks", photoMarks[index]);
                startActivityForResult(intent, MARK_REQUEST_BASE + index);
            });
            card.addView(mark);
        } else {
            TextView icon = text("＋", 26, ORANGE, false);
            icon.setGravity(Gravity.CENTER);
            icon.setBackground(shape(Color.rgb(255, 233, 222), 14, 0));
            card.addView(icon, new LinearLayout.LayoutParams(dp(48), dp(48)));
            TextView name = text(PHOTO_TITLES[index], 14, INK, true);
            name.setGravity(Gravity.CENTER);
            addTop(card, name, 10);
            TextView hint = text(index == 6 ? "Бирка или номер детали" : "Одно фото", 12, MUTED, false);
            hint.setGravity(Gravity.CENTER);
            addTop(card, hint, 4);
        }
        card.setContentDescription(PHOTO_TITLES[index] + (photos[index] == null ? ". Одно фото" : ". Фото добавлено, нажмите для замены"));
    }

    private void updatePhotoCount() {
        int count = 0;
        for (Uri photo : photos) if (photo != null) count++;
        photoCount.setText(count + " / " + photos.length);
    }

    private EditText field(LinearLayout page, String label, String hint, int inputType, boolean multiline) {
        TextView labelView = text(label, 13, INK, true);
        addTop(page, labelView, 18);
        EditText input = new EditText(this);
        input.setTextSize(14);
        input.setTextColor(INK);
        input.setHintTextColor(Color.rgb(170, 176, 169));
        input.setHint(hint);
        input.setInputType(inputType);
        input.setSingleLine(!multiline);
        input.setGravity(multiline ? Gravity.TOP | Gravity.START : Gravity.CENTER_VERTICAL);
        input.setPadding(dp(15), dp(14), dp(15), dp(14));
        input.setBackground(shape(Color.WHITE, 12, LINE));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, dp(multiline ? 110 : 52));
        params.topMargin = dp(8);
        page.addView(input, params);
        return input;
    }

    private void renderNavigation() {
        navigation.removeAllViews();
        String[] icons = {"＋", "▤", "⚙"};
        String[] labels = {"Новый товар", "Черновики", "Настройки"};
        for (int i = 0; i < labels.length; i++) {
            final int page = i;
            LinearLayout item = vertical();
            item.setGravity(Gravity.CENTER);
            int color = i == currentPage ? ORANGE : MUTED;
            TextView icon = text(icons[i], 23, color, true);
            icon.setGravity(Gravity.CENTER);
            item.addView(icon);
            TextView label = text(labels[i], 11, color, i == currentPage);
            label.setGravity(Gravity.CENTER);
            addTop(item, label, 3);
            item.setContentDescription(labels[i] + (i == currentPage ? ", выбрано" : ""));
            item.setOnClickListener(v -> showPage(page));
            navigation.addView(item, new LinearLayout.LayoutParams(0, -1, 1));
        }
    }

    private void comingSoon(String feature) {
        Toast.makeText(this, feature + " появится позже", Toast.LENGTH_SHORT).show();
    }

    private LinearLayout page() {
        LinearLayout layout = vertical();
        layout.setPadding(dp(22), 0, dp(22), dp(32));
        return layout;
    }

    private ScrollView scroll(LinearLayout child) {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        scroll.addView(child);
        return scroll;
    }

    private LinearLayout vertical() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    private LinearLayout horizontal() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.HORIZONTAL);
        return layout;
    }

    private TextView text(String value, int size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return view;
    }

    private void addTop(LinearLayout parent, View child, int margin) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(margin);
        parent.addView(child, params);
    }

    private GradientDrawable shape(int color, int radius, int stroke) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radius));
        if (stroke != 0) drawable.setStroke(dp(1), stroke);
        return drawable;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
