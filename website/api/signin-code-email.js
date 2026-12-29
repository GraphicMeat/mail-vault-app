// The mail that carries a Premium sign-in code (signin-code.js), for the phone and the computer. Pure functions,
// nine locales shared with the email-me-the-link mail. Nothing the requester
// typed reaches the body except the code and the link's token we generated: one link to our own
// site (signin-open.js) that signs in with nothing to type, two static pictures from it (icon,
// illustration) and nothing else remote, no tracking, and the code is not in the subject line.
const { LOCALES, resolveLocale, escapeHtml } = require('./send-link-email');

// The page behind the link (signin-open.js).
const SIGNIN_OPEN_PATH = '/api/billing/signin/open';

const COPY = {
  'en': {
    subject: 'Your MailVault sign-in code',
    heading: 'Your sign-in code',
    intro: 'Enter this code in MailVault to sign in to Premium.',
    autofill: 'If MailVault is open, it fills the code in for you.',
    heroAlt: 'A sealed envelope sends a key to a computer, which unlocks.',
    openHint: "Press the button. It logs you in with nothing to type, works once and expires in 10 minutes.",
    open: "Log in to MailVault",
    approve: "Log in the device that is waiting",
    approveHint: "The waiting device shows this. Only continue if you asked to log in and it matches:",
    openHere: "Open MailVault on this device",
    openAgain: "You can also type the code from the email in MailVault.",
    done: "Done. Your other device is logging in.",
    gone: "This link was already used or has expired. Ask for a new email in MailVault.",
    noneSubject: "No MailVault subscription for this address",
    none: "Someone, probably you, asked to log in to MailVault with this address. There is no subscription bought on our website under it.",
    noneHint: "If you subscribed with another address, use that one. If you bought Premium in the App Store or on Google Play, press Restore Purchases in the app. If it was not you, ignore this email.",
    expires: 'The code works once and expires in 10 minutes.',
    whatTitle: "What is this code?",
    whatIs: "It's a one-time key that connects this copy of MailVault to the Premium you already have. It isn't a payment, and it doesn't create a new account or a second subscription.",
    whatEvery: "You get a new code every time you sign in, for example on another device or after reinstalling. Every code opens the same Premium. Old codes simply stop working.",
    ignore: 'If you did not ask for it, ignore this email. Nobody can sign in without this email.',
    footerBrand: 'MailVault by Graphic Meat',
  },
  'de': {
    subject: 'Dein MailVault-Anmeldecode',
    heading: 'Dein Anmeldecode',
    intro: 'Gib diesen Code in MailVault ein, um dich bei Premium anzumelden.',
    autofill: 'Ist MailVault geöffnet, trägt es den Code für dich ein.',
    heroAlt: 'Ein versiegelter Umschlag schickt einen Schlüssel an einen Computer, der sich entsperrt.',
    openHint: "Drücke auf die Schaltfläche. Du bist angemeldet, ohne etwas einzugeben. Sie gilt einmal und läuft in 10 Minuten ab.",
    open: "Bei MailVault anmelden",
    approve: "Wartendes Gerät anmelden",
    approveHint: "Das wartende Gerät zeigt dies an. Fahre nur fort, wenn du dich anmelden wolltest und es übereinstimmt:",
    openHere: "MailVault auf diesem Gerät öffnen",
    openAgain: "Du kannst auch den Code aus der E-Mail in MailVault eingeben.",
    done: "Fertig. Dein anderes Gerät wird angemeldet.",
    gone: "Dieser Link wurde schon verwendet oder ist abgelaufen. Fordere in MailVault eine neue E-Mail an.",
    noneSubject: "Kein MailVault-Abo für diese Adresse",
    none: "Jemand, wahrscheinlich du, wollte sich mit dieser Adresse bei MailVault anmelden. Unter ihr gibt es kein Abo, das auf unserer Website gekauft wurde.",
    noneHint: "Hast du mit einer anderen Adresse abonniert, verwende diese. Hast du Premium im App Store oder bei Google Play gekauft, drücke in der App auf „Käufe wiederherstellen“. Warst du es nicht, ignoriere diese E-Mail.",
    expires: 'Der Code gilt einmal und läuft in 10 Minuten ab.',
    whatTitle: "Was ist dieser Code?",
    whatIs: "Er ist ein einmaliger Schlüssel, der diese Kopie von MailVault mit deinem bestehenden Premium verbindet. Er ist keine Zahlung und legt weder ein neues Konto noch ein zweites Abo an.",
    whatEvery: "Bei jeder Anmeldung bekommst du einen neuen Code, zum Beispiel auf einem anderen Gerät oder nach einer Neuinstallation. Jeder Code öffnet dasselbe Premium. Alte Codes funktionieren einfach nicht mehr.",
    ignore: 'Hast du ihn nicht angefordert, ignoriere diese E-Mail. Ohne diese E-Mail kann sich niemand anmelden.',
    footerBrand: 'MailVault von Graphic Meat',
  },
  'fr': {
    subject: 'Votre code de connexion MailVault',
    heading: 'Votre code de connexion',
    intro: 'Saisissez ce code dans MailVault pour vous connecter à Premium.',
    autofill: 'Si MailVault est ouvert, il saisit le code pour vous.',
    heroAlt: 'Une enveloppe scellée envoie une clé à un ordinateur, qui se déverrouille.',
    openHint: "Appuyez sur le bouton. Il vous connecte sans rien saisir, ne sert qu'une fois et expire dans 10 minutes.",
    open: "Se connecter à MailVault",
    approve: "Connecter l'appareil en attente",
    approveHint: "L'appareil en attente affiche ceci. Continuez seulement si vous avez demandé à vous connecter et que c'est identique :",
    openHere: "Ouvrir MailVault sur cet appareil",
    openAgain: "Vous pouvez aussi saisir dans MailVault le code reçu par e-mail.",
    done: "C'est fait. Votre autre appareil se connecte.",
    gone: "Ce lien a déjà été utilisé ou a expiré. Demandez un nouvel e-mail dans MailVault.",
    noneSubject: "Aucun abonnement MailVault pour cette adresse",
    none: "Quelqu'un, sans doute vous, a demandé à se connecter à MailVault avec cette adresse. Aucun abonnement acheté sur notre site n'y est associé.",
    noneHint: "Si vous vous êtes abonné avec une autre adresse, utilisez celle-là. Si vous avez acheté Premium dans l'App Store ou sur Google Play, appuyez sur Restaurer les achats dans l'application. Si ce n'était pas vous, ignorez cet e-mail.",
    expires: 'Le code ne sert qu\'une fois et expire dans 10 minutes.',
    whatTitle: "À quoi sert ce code ?",
    whatIs: "C'est une clé à usage unique qui relie cette copie de MailVault au Premium que vous avez déjà. Ce n'est pas un paiement, et il ne crée ni nouveau compte ni second abonnement.",
    whatEvery: "Vous recevez un nouveau code à chaque connexion, par exemple sur un autre appareil, ou après une réinstallation. Chaque code ouvre le même Premium. Les anciens codes cessent simplement de fonctionner.",
    ignore: 'Si vous ne l\'avez pas demandé, ignorez cet e-mail. Personne ne peut se connecter sans cet e-mail.',
    footerBrand: 'MailVault par Graphic Meat',
  },
  'es': {
    subject: 'Tu código de acceso de MailVault',
    heading: 'Tu código de acceso',
    intro: 'Introduce este código en MailVault para iniciar sesión en Premium.',
    autofill: 'Si MailVault está abierto, rellena el código por ti.',
    heroAlt: 'Un sobre sellado envía una llave a un ordenador, que se desbloquea.',
    openHint: "Pulsa el botón. Inicia sesión sin que escribas nada, sirve una sola vez y caduca en 10 minutos.",
    open: "Iniciar sesión en MailVault",
    approve: "Iniciar sesión en el dispositivo que espera",
    approveHint: "El dispositivo que espera muestra esto. Continúa solo si pediste iniciar sesión y coincide:",
    openHere: "Abrir MailVault en este dispositivo",
    openAgain: "También puedes escribir en MailVault el código del correo.",
    done: "Listo. Tu otro dispositivo está iniciando sesión.",
    gone: "Este enlace ya se usó o ha caducado. Pide un correo nuevo en MailVault.",
    noneSubject: "No hay ninguna suscripción de MailVault con esta dirección",
    none: "Alguien, probablemente tú, pidió iniciar sesión en MailVault con esta dirección. No tiene ninguna suscripción comprada en nuestro sitio web.",
    noneHint: "Si te suscribiste con otra dirección, usa esa. Si compraste Premium en el App Store o en Google Play, pulsa Restaurar compras en la app. Si no fuiste tú, ignora este correo.",
    expires: 'El código sirve una sola vez y caduca en 10 minutos.',
    whatTitle: "¿Qué es este código?",
    whatIs: "Es una llave de un solo uso que conecta esta copia de MailVault con el Premium que ya tienes. No es un pago y no crea una cuenta nueva ni una segunda suscripción.",
    whatEvery: "Recibes un código nuevo cada vez que inicias sesión, por ejemplo en otro dispositivo, o tras reinstalar. Todos los códigos abren el mismo Premium. Los códigos antiguos simplemente dejan de funcionar.",
    ignore: 'Si no lo pediste, ignora este correo. Nadie puede iniciar sesión sin este correo.',
    footerBrand: 'MailVault de Graphic Meat',
  },
  'it': {
    subject: 'Il tuo codice di accesso MailVault',
    heading: 'Il tuo codice di accesso',
    intro: 'Inserisci questo codice in MailVault per accedere a Premium.',
    autofill: 'Se MailVault è aperto, inserisce il codice al posto tuo.',
    heroAlt: 'Una busta sigillata invia una chiave a un computer, che si sblocca.',
    openHint: "Premi il pulsante. Accedi senza digitare nulla. Vale una sola volta e scade tra 10 minuti.",
    open: "Accedi a MailVault",
    approve: "Fai accedere il dispositivo in attesa",
    approveHint: "Il dispositivo in attesa mostra questo. Continua solo se hai chiesto di accedere e corrisponde:",
    openHere: "Apri MailVault su questo dispositivo",
    openAgain: "Puoi anche inserire in MailVault il codice ricevuto via e-mail.",
    done: "Fatto. L'altro dispositivo sta accedendo.",
    gone: "Questo link è già stato usato o è scaduto. Richiedi una nuova e-mail in MailVault.",
    noneSubject: "Nessun abbonamento MailVault per questo indirizzo",
    none: "Qualcuno, probabilmente tu, ha chiesto di accedere a MailVault con questo indirizzo. Non risulta alcun abbonamento acquistato sul nostro sito.",
    noneHint: "Se ti sei abbonato con un altro indirizzo, usa quello. Se hai acquistato Premium nell'App Store o su Google Play, premi Ripristina acquisti nell'app. Se non sei stato tu, ignora questa e-mail.",
    expires: 'Il codice vale una sola volta e scade tra 10 minuti.',
    whatTitle: "Che cos'è questo codice?",
    whatIs: "È una chiave monouso che collega questa copia di MailVault al Premium che hai già. Non è un pagamento e non crea un nuovo account né un secondo abbonamento.",
    whatEvery: "Ricevi un nuovo codice ogni volta che accedi, per esempio su un altro dispositivo, o dopo una reinstallazione. Ogni codice apre lo stesso Premium. I codici vecchi smettono semplicemente di funzionare.",
    ignore: 'Se non l\'hai richiesto, ignora questa e-mail. Senza questa e-mail nessuno può accedere.',
    footerBrand: 'MailVault di Graphic Meat',
  },
  'ja': {
    subject: 'MailVaultのログインコード',
    heading: 'ログインコード',
    intro: 'MailVaultにこのコードを入力して、Premiumにログインしてください。',
    autofill: 'MailVaultを開いていれば、コードは自動で入力されます。',
    heroAlt: '封をした封筒が鍵をコンピューターに届け、ロックが解除されます。',
    openHint: "ボタンを押してください。何も入力せずにログインできます。1回のみ有効で、10分で期限切れになります。",
    open: "MailVaultにログイン",
    approve: "待機中のデバイスでログイン",
    approveHint: "待機中のデバイスには次の文字が表示されています。ご自身がログインを求め、文字が一致する場合のみ続けてください。",
    openHere: "このデバイスでMailVaultを開く",
    openAgain: "メールに記載のコードをMailVaultに入力することもできます。",
    done: "完了しました。もう一方のデバイスでログインしています。",
    gone: "このリンクはすでに使用済みか、期限が切れています。MailVaultで新しいメールをリクエストしてください。",
    noneSubject: "このアドレスのMailVaultサブスクリプションはありません",
    none: "このアドレスでMailVaultへのログインがリクエストされました（おそらくご本人によるものです）。当社ウェブサイトで購入されたサブスクリプションは、このアドレスには見つかりませんでした。",
    noneHint: "別のアドレスで登録した場合は、そちらをお使いください。App StoreまたはGoogle PlayでPremiumを購入した場合は、アプリで「購入を復元」を押してください。心当たりがない場合は、このメールを無視してください。",
    expires: 'コードは1回のみ有効で、10分で期限切れになります。',
    whatTitle: "このコードについて",
    whatIs: "このコードは、このMailVaultをすでにお持ちのPremiumにつなぐための1回限りの鍵です。支払いではなく、新しいアカウントや2つ目のサブスクリプションが作られることもありません。",
    whatEvery: "別のデバイスや再インストール後など、ログインするたびに新しいコードが届きます。どのコードでも同じPremiumが開きます。古いコードは使えなくなるだけです。",
    ignore: '心当たりがない場合は、このメールを無視してください。このメールがなければ誰もログインできません。',
    footerBrand: 'MailVault by Graphic Meat',
  },
  'ko': {
    subject: 'MailVault 로그인 코드',
    heading: '로그인 코드',
    intro: 'MailVault에 이 코드를 입력해 Premium에 로그인하세요.',
    autofill: 'MailVault가 열려 있으면 코드가 자동으로 입력됩니다.',
    heroAlt: '봉인된 봉투가 컴퓨터로 열쇠를 보내 잠금이 풀립니다.',
    openHint: "버튼을 누르세요. 아무것도 입력하지 않고 로그인됩니다. 한 번만 사용할 수 있고 10분 후에 만료됩니다.",
    open: "MailVault에 로그인",
    approve: "기다리는 기기에서 로그인",
    approveHint: "기다리는 기기에 다음이 표시됩니다. 직접 로그인을 요청했고 표시가 일치할 때만 계속하세요.",
    openHere: "이 기기에서 MailVault 열기",
    openAgain: "이메일에 있는 코드를 MailVault에 입력해도 됩니다.",
    done: "완료되었습니다. 다른 기기에서 로그인하고 있습니다.",
    gone: "이 링크는 이미 사용되었거나 만료되었습니다. MailVault에서 새 이메일을 요청하세요.",
    noneSubject: "이 주소로 된 MailVault 구독이 없습니다",
    none: "누군가(아마도 본인)가 이 주소로 MailVault 로그인을 요청했습니다. 이 주소로 웹사이트에서 구매한 구독이 없습니다.",
    noneHint: "다른 주소로 구독했다면 그 주소를 사용하세요. App Store나 Google Play에서 Premium을 구매했다면 앱에서 구매 복원을 누르세요. 요청하지 않으셨다면 이 이메일을 무시하세요.",
    expires: '코드는 한 번만 사용할 수 있고 10분 후에 만료됩니다.',
    whatTitle: "이 코드는 무엇인가요?",
    whatIs: "이 MailVault를 이미 가지고 계신 Premium에 연결하는 일회용 열쇠입니다. 결제가 아니며, 새 계정이나 두 번째 구독을 만들지 않습니다.",
    whatEvery: "다른 기기에서, 또는 다시 설치한 뒤 등 로그인할 때마다 새 코드가 발송됩니다. 어떤 코드든 같은 Premium을 엽니다. 이전 코드는 더 이상 작동하지 않을 뿐입니다.",
    ignore: '요청하지 않으셨다면 이 이메일을 무시하세요. 이 이메일이 없으면 아무도 로그인할 수 없습니다.',
    footerBrand: 'MailVault by Graphic Meat',
  },
  'zh': {
    subject: '你的 MailVault 登录验证码',
    heading: '你的登录验证码',
    intro: '在 MailVault 中输入此验证码即可登录 Premium。',
    autofill: '如果 MailVault 已打开，它会自动帮你填写验证码。',
    heroAlt: '一封密封的信把钥匙送到电脑，电脑随即解锁。',
    openHint: "按下按钮，无需输入任何内容即可登录。按钮只能使用一次，10 分钟后失效。",
    open: "登录 MailVault",
    approve: "在等待的设备上登录",
    approveHint: "等待的设备会显示以下字符。只有当你本人请求登录且字符一致时才继续：",
    openHere: "在此设备上打开 MailVault",
    openAgain: "你也可以在 MailVault 中输入邮件里的验证码。",
    done: "完成。你的另一台设备正在登录。",
    gone: "该链接已被使用或已过期。请在 MailVault 中重新获取邮件。",
    noneSubject: "此地址没有 MailVault 订阅",
    none: "有人（可能是你）请求用此地址登录 MailVault。此地址下没有在我们网站上购买的订阅。",
    noneHint: "如果你使用其他地址订阅，请改用那个地址。如果你在 App Store 或 Google Play 购买了 Premium，请在应用中按“恢复购买”。如果不是你本人请求的，请忽略这封邮件。",
    expires: '验证码只能使用一次，10 分钟后失效。',
    whatTitle: "这个验证码是什么？",
    whatIs: "它是一把一次性钥匙，把这份 MailVault 连接到你已经拥有的 Premium。它不是付款，也不会创建新账户或第二个订阅。",
    whatEvery: "每次登录都会收到新的验证码，例如在另一台设备上，或重新安装之后。每个验证码打开的都是同一个 Premium。旧验证码只是不再有效。",
    ignore: '如果不是你本人请求的，请忽略这封邮件。没有这封邮件，任何人都无法登录。',
    footerBrand: 'MailVault，Graphic Meat 出品',
  },
  'pt-br': {
    subject: 'Seu código de acesso do MailVault',
    heading: 'Seu código de acesso',
    intro: 'Digite este código no MailVault para entrar no Premium.',
    autofill: 'Se o MailVault estiver aberto, ele preenche o código para você.',
    heroAlt: 'Um envelope lacrado envia uma chave para um computador, que é desbloqueado.',
    openHint: "Pressione o botão. Ele faz o login sem você digitar nada, vale uma única vez e expira em 10 minutos.",
    open: "Entrar no MailVault",
    approve: "Entrar no dispositivo que está esperando",
    approveHint: "O dispositivo que está esperando mostra isto. Continue só se você pediu para entrar e for igual:",
    openHere: "Abrir o MailVault neste dispositivo",
    openAgain: "Você também pode digitar no MailVault o código do e-mail.",
    done: "Pronto. Seu outro dispositivo está entrando.",
    gone: "Este link já foi usado ou expirou. Peça um novo e-mail no MailVault.",
    noneSubject: "Nenhuma assinatura do MailVault para este endereço",
    none: "Alguém, provavelmente você, pediu para entrar no MailVault com este endereço. Não há nenhuma assinatura comprada no nosso site com ele.",
    noneHint: "Se você assinou com outro endereço, use esse. Se comprou o Premium na App Store ou no Google Play, pressione Restaurar compras no app. Se não foi você, ignore este e-mail.",
    expires: 'O código vale uma única vez e expira em 10 minutos.',
    whatTitle: "O que é este código?",
    whatIs: "É uma chave de uso único que conecta esta cópia do MailVault ao Premium que você já tem. Não é um pagamento e não cria uma conta nova nem uma segunda assinatura.",
    whatEvery: "Você recebe um código novo sempre que entra, por exemplo em outro dispositivo, ou depois de reinstalar. Todo código abre o mesmo Premium. Os códigos antigos simplesmente param de funcionar.",
    ignore: 'Se você não pediu, ignore este e-mail. Ninguém consegue entrar sem este e-mail.',
    footerBrand: 'MailVault da Graphic Meat',
  },
};

// Light first (most clients ignore the dark media query); the query repaints for those that honour it.
const C = {
  page: '#f3f4f9', card: '#ffffff', ink: '#1c1d29', muted: '#5f6372', line: '#e3e5ee',
  brand: '#5b5cf0', brandInk: '#3b3db8', codeBg: '#f0f1ff', codeLine: '#cfd2ff', hero: '#0e0d12',
};
// Two pictures, both static files on our own site and the same for every mail (nothing per
// reader in the URL): the app icon beside the name, and the illustration.
const ICON_URL = 'https://mailvaultapp.com/assets/email/mailvault-icon.png';
const HERO_URL = 'https://mailvaultapp.com/assets/email/signin-code.jpg';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "'SF Mono',SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

// `ref`: the request ref the asking device made (signin-code.js), added to the subject after a
// language-neutral separator so each device's watcher finds its own mail. Without one the
// subject is the plain localized one (the fixture and the apps' subject list follow that).
// `token`: what the link signs in with (web-billing.js mintSigninToken). It goes behind the #, which
// no browser sends to a server. Without one the mail has the code alone. `asker`: what the device
// that asked runs on, with `ref` behind the # too, when it waits for the mail to be opened
// elsewhere (signin-code.js `wait`).
function buildSigninCodeEmail(lang, code, ref = null, token = null, asker = null) {
  const locale = resolveLocale(lang);
  const t = COPY[locale];
  const subject = ref ? `${t.subject} · ${ref}` : t.subject;
  const e = escapeHtml;
  const link = token && `https://mailvaultapp.com${SIGNIN_OPEN_PATH}?lang=${encodeURIComponent(locale)}#${[token, ...(asker ? [ref, asker] : [])].join('.')}`;
  const text = [t.heading, '', ...(link ? [t.openHint, `${t.open}: ${link}`, ''] : []), t.intro, t.autofill, '', code, '', t.expires, '', t.whatTitle, t.whatIs, '', t.whatEvery, '', '--', t.ignore, t.footerBrand, ''].join('\n');
  // The code is spaced with letter-spacing, which also pads its right edge: the same left padding keeps it centred.
  const body = `      <h1 class="mv-ink mv-h1" style="margin:0 0 10px;font-size:22px;line-height:1.3;font-weight:700;color:${C.ink};">${e(t.heading)}</h1>
${link ? `      <p class="mv-ink" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${C.ink};">${e(t.openHint)}</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px;"><tr>
        <td align="center" bgcolor="${C.brand}" style="border-radius:12px;background-color:${C.brand};"><a href="${e(link)}" style="display:block;padding:15px 20px;font-family:${FONT};font-size:16px;line-height:1.3;font-weight:700;color:#ffffff;text-decoration:none;">${e(t.open)}</a></td>
      </tr></table>
` : ''}      <p class="mv-ink" style="margin:0 0 4px;font-size:15px;line-height:1.6;color:${C.ink};">${e(t.intro)}</p>
      <p class="mv-muted" style="margin:0 0 24px;font-size:15px;line-height:1.6;color:${C.muted};">${e(t.autofill)}</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="mv-code" align="center" bgcolor="${C.codeBg}" style="padding:18px 0 18px 10px;border:1px solid ${C.codeLine};border-radius:12px;background-color:${C.codeBg};font-family:${MONO};font-size:34px;line-height:1.2;font-weight:700;letter-spacing:10px;color:${C.brandInk};white-space:nowrap;">${e(code)}</td>
      </tr></table>
      <p class="mv-muted" style="margin:16px 0 0;font-size:13px;line-height:1.6;color:${C.muted};text-align:center;">${e(t.expires)}</p>
      <h2 class="mv-ink" style="margin:28px 0 6px;font-size:15px;line-height:1.4;font-weight:700;color:${C.ink};">${e(t.whatTitle)}</h2>
      <p class="mv-ink" style="margin:0 0 10px;font-size:15px;line-height:1.6;color:${C.ink};">${e(t.whatIs)}</p>
      <p class="mv-ink" style="margin:0;font-size:15px;line-height:1.6;color:${C.ink};">${e(t.whatEvery)}</p>
      <hr class="mv-rule" style="margin:28px 0 20px;border:0;border-top:1px solid ${C.line};">
      <p class="mv-muted" style="margin:0;font-size:13px;line-height:1.6;color:${C.muted};">${e(t.ignore)}</p>
`;
  return { subject, text, html: page(locale, { title: t.subject, preview: t.expires, body }) };
}

// The answer to an address with no subscription bought on the website: its owner alone reads it.
// The subject is not a sign-in mail's, so no app looks for a code in it.
function buildNoSubscriptionEmail(lang) {
  const locale = resolveLocale(lang);
  const t = COPY[locale];
  const p = (text, end) => `      <p class="mv-ink" style="margin:0 0 ${end}px;font-size:15px;line-height:1.6;color:${C.ink};">${escapeHtml(text)}</p>\n`;
  const body = `      <h1 class="mv-ink mv-h1" style="margin:0 0 10px;font-size:22px;line-height:1.3;font-weight:700;color:${C.ink};">${escapeHtml(t.noneSubject)}</h1>\n${p(t.none, 10)}${p(t.noneHint, 0)}`;
  return {
    subject: t.noneSubject,
    text: [t.noneSubject, '', t.none, '', t.noneHint, '', '--', t.footerBrand, ''].join('\n'),
    html: page(locale, { title: t.noneSubject, preview: t.none, body }),
  };
}

// The frame of both mails.
function page(locale, { title, preview, body }) {
  const t = COPY[locale];
  const e = escapeHtml;
  return `<!DOCTYPE html>
<html lang="${e(LOCALES[locale].html)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${e(title)}</title>
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  @media only screen and (max-width: 520px) {
    .mv-outer { padding: 20px 10px !important; }
    .mv-body { padding: 24px 20px 22px !important; }
    .mv-h1 { font-size: 20px !important; }
    .mv-code { font-size: 28px !important; letter-spacing: 6px !important; padding-left: 6px !important; }
  }
  @media (prefers-color-scheme: dark) {
    .mv-page { background-color: #101119 !important; }
    .mv-card { background-color: #1b1c27 !important; border-color: #2e3040 !important; }
    .mv-ink { color: #f2f2f7 !important; }
    .mv-muted { color: #a9adbd !important; }
    .mv-code { background-color: #23244a !important; border-color: #3d3f7a !important; color: #e4e5ff !important; }
    .mv-rule { border-color: #2e3040 !important; }
    .mv-brand { color: #b3b5ff !important; }
  }
</style>
</head>
<body class="mv-page" style="margin:0;padding:0;background-color:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${e(preview)}</div>
<table role="presentation" class="mv-page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background-color:${C.page};">
<tr><td class="mv-outer" align="center" style="padding:40px 16px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:520px;">
  <tr><td style="padding:0 4px 14px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td valign="middle" style="font-size:0;line-height:0;"><img src="${ICON_URL}" width="28" height="28" alt="" style="display:block;width:28px;height:28px;border:0;"></td>
      <td class="mv-brand" valign="middle" style="padding-left:8px;font-family:${FONT};font-size:17px;font-weight:700;letter-spacing:-0.01em;color:${C.brandInk};">MailVault</td>
    </tr></table>
  </td></tr>
  <tr><td>
    <table role="presentation" class="mv-card" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.card}" style="width:100%;background-color:${C.card};border:1px solid ${C.line};border-radius:16px;border-collapse:separate;overflow:hidden;">
    <tr><td bgcolor="${C.hero}" style="background-color:${C.hero};border-radius:15px 15px 0 0;font-size:0;line-height:0;">
      <img src="${HERO_URL}" width="520" alt="${e(t.heroAlt)}" style="display:block;width:100%;max-width:520px;height:auto;border:0;border-radius:15px 15px 0 0;color:#d9d6e6;font-family:${FONT};font-size:13px;line-height:1.4;">
    </td></tr>
    <tr><td class="mv-body" style="padding:30px 32px 28px;font-family:${FONT};">
${body}    </td></tr>
    </table>
  </td></tr>
  <tr><td align="center" style="padding:18px 10px 0;font-family:${FONT};">
    <p class="mv-muted" style="margin:0;font-size:12px;line-height:1.6;color:${C.muted};">${e(t.footerBrand)}</p>
  </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>
`;
}

module.exports = { COPY, SIGNIN_OPEN_PATH, C, FONT, ICON_URL, buildSigninCodeEmail, buildNoSubscriptionEmail };
