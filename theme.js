(() => {
    const key = 'lunette-theme';
    const system = window.matchMedia('(prefers-color-scheme: light)');
    const themeColor = document.querySelector('meta[name="theme-color"]');
    let preference;
    let toggle;

    function applyTheme() {
        const light = preference === 'light' || (preference !== 'dark' && system.matches);
        document.documentElement.dataset.theme = light ? 'light' : 'dark';
        themeColor.content = light ? '#F6F8FB' : '#101318';
        toggle?.setAttribute('aria-checked', String(!light));
    }

    try {
        preference = localStorage.getItem(key);
    } catch {
        // Storage can be blocked even when reading a preference.
    }
    applyTheme();
    system.addEventListener('change', applyTheme);

    window.addEventListener('storage', event => {
        if (event.key === key || event.key === null) {
            preference = event.newValue;
            applyTheme();
        }
    });

    document.addEventListener('DOMContentLoaded', () => {
        toggle = document.querySelector('.theme-switch');
        if (!toggle) return;

        applyTheme();
        toggle.hidden = false;
        toggle.addEventListener('click', () => {
            preference = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
            applyTheme();
            try {
                localStorage.setItem(key, preference);
            } catch {
                // Keep the switch usable for this page when storage is disabled.
            }
        });
    });
})();
