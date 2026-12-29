// Thread-digest secret and PII scrubber. Runs before any local state file or
// outbound decision-model payload is persisted or transmitted. Pure: no I/O.

const ALLOWED_EMAIL_SUFFIXES = ["@users.noreply.github.com", "@localhost"];
const ALLOWED_EMAILS = new Set(["agent@example.com"]);

const BACKTICK_GUARD = String.raw`(?<!(?<!\x60)\x60[A-Za-z0-9_.-]+[ \t]*[:=][ \t]*)`;
const QUOTED_SECRET = String.raw`(?:"(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:"|$))(?:\\.|[^"\\\r\n])+"?|'(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:'(?!')|$))(?:\\.|''|[^'\\\r\n])+'?|${BACKTICK_GUARD}\x60(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:\x60|$))(?:\\.|[^\x60\\\r\n])+\x60?|\\\x60(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\\\x60)(?:\\\\|\\(?!\x60)|[^\x60\\\r\n])+\\\x60)`;
const MULTILINE_QUOTED_SECRET = String.raw`(?:"(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:"|$))(?:\\[\s\S]|(?!\r?\n[ \t]*\{[ \t]*")[^"\\]){1,8192}(?:"|$)|'(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:'(?!')|$))(?:\\[\s\S]|''|[^'\\]){1,8192}(?:'|$)|${BACKTICK_GUARD}\x60(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:\x60|$))(?:\\[\s\S]|[^\x60\\]){1,8192}(?:\x60|$)|\\\x60(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?:\\\x60|$))(?:\\\\|\\(?!\x60)|[^\x60\\]){1,8192}(?:\\\x60|$))`;
const quoteWrap = (val) => (val.startsWith("\\`") ? "\\`" : val[0]);
const DELIM_COMMA_OR_SEMI = String.raw`[,;](?=$|[\s"'\\}\]\r\n]|[A-Za-z0-9_."'-]+[ \t]*[:=])`;
const NON_DELIM_COMMA_OR_SEMI = String.raw`[,;](?![\s"'\\}\]\r\n]|[A-Za-z0-9_."'-]+[ \t]*[:=])`;
const DELIM_AMP = String.raw`&(?=$|[\s&"'\\}\]\r\n]|[A-Za-z0-9_.-]+[ \t]*=)`;
const NON_DELIM_AMP = String.raw`&(?![\s&"'\\}\]\r\n]|[A-Za-z0-9_.-]+[ \t]*=)`;
const QUOTED_OR_BARE_SECRET_4 = String.raw`(?:${QUOTED_SECRET}|(?:\[REDACTED(?:_[A-Z0-9_]+)?\]|${NON_DELIM_COMMA_OR_SEMI}|${NON_DELIM_AMP}|[^\s"',;&\x60}\]\r\n]){4,})`;
const QUOTED_OR_BARE_SECRET_1 = String.raw`(?:${QUOTED_SECRET}|(?:\[REDACTED(?:_[A-Z0-9_]+)?\]|${NON_DELIM_COMMA_OR_SEMI}|${NON_DELIM_AMP}|[^\s"',;&\x60}\]\r\n])+)`;
const EXEMPT_LITERAL = String.raw`(?:null|true|false|undefined|none)(?=$|[\s"'\x60}\]\r\n]|${DELIM_COMMA_OR_SEMI}|${DELIM_AMP}|\\[nrt"'\x60\\])`;
const ESCAPED_EXEMPT_LITERAL = String.raw`(?:null|true|false|undefined|none)(?=$|[\s"'\\}\]\r\n]|${DELIM_COMMA_OR_SEMI}|${DELIM_AMP})`;
const ALREADY_REDACTED_OR_LITERAL = String.raw`(?:"""\[REDACTED(?:_[A-Z0-9_]+)?\]"""|'''\[REDACTED(?:_[A-Z0-9_]+)?\]'''|"\[REDACTED(?:_[A-Z0-9_]+)?\]"|'\[REDACTED(?:_[A-Z0-9_]+)?\]'|\x60\[REDACTED(?:_[A-Z0-9_]+)?\]\x60|\\\x60\[REDACTED(?:_[A-Z0-9_]+)?\]\\\x60|\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\x60?#}\])\r\n]|${DELIM_COMMA_OR_SEMI}|${DELIM_AMP}|\\[nrt"'\x60\\])|${EXEMPT_LITERAL}|""""""(?=$|[\s,;}\]\r\n])|''''''(?=$|[\s,;}\]\r\n])|""(?=$|[\s,;}\]\r\n])|''(?=$|[\s,;}\]\r\n])|\x60\x60(?=$|[\s,;}\]\r\n])|\\\x60\\\x60(?=$|[\s,;}\]\r\n]))`;
const YAML_KEY_LOOKAHEAD = String.raw`(?:["'][^"'\r\n]+["']|[A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]|$|\r?\n)`;
const BLOCK_INLINE_PAIR_LOOKAHEAD = String.raw`(?:${YAML_KEY_LOOKAHEAD}|[A-Za-z0-9_.-]+[ \t]*=)`;
const FLOW_SCALAR_END = String.raw`(?=[ \t]*(?:$|[#",;}\]\r\n]|\\[nrt"']))`;
const FLOW_EXEMPT_LITERAL = String.raw`(?:null|true|false|undefined|none|~)${FLOW_SCALAR_END}`;
const FLOW_ALREADY_REDACTED_OR_LITERAL = String.raw`(?:(?:"""\[REDACTED(?:_[A-Z0-9_]+)?\]"""|'''\[REDACTED(?:_[A-Z0-9_]+)?\]'''|"\[REDACTED(?:_[A-Z0-9_]+)?\]"|'\[REDACTED(?:_[A-Z0-9_]+)?\]'|\x60\[REDACTED(?:_[A-Z0-9_]+)?\]\x60|\[REDACTED(?:_[A-Z0-9_]+)?\]|""""""|''''''|""|''|\x60\x60)${FLOW_SCALAR_END}|${FLOW_EXEMPT_LITERAL})`;
const FLOW_SCALAR_SEGMENT = String.raw`(?:\[REDACTED(?:_[A-Z0-9_]+)?\]|\[(?!(?:REDACTED(?:_[A-Z0-9_]+)?\]))|(?![ \t]+#|\\[nrt"'])[^\r\n",;}\[\]])+`;
const FLOW_PLAIN_CONT = String.raw`\r?\n[ \t]*(?=\S)(?![#",;}\]]|${YAML_KEY_LOOKAHEAD})${FLOW_SCALAR_SEGMENT}`;
const FLOW_UNQUOTED_YAML_SCALAR = String.raw`(?![#{\s"'\x60,;}\]\r\n]|\[(?!(?:REDACTED(?:_[A-Z0-9_]+)?\]))|[|>](?:[+-]?\d+|\d+[+-]?|[+-])?[ \t]*(?:#[^\r\n]*)?(?:$|[\r\n]|\\[rn]))${FLOW_SCALAR_SEGMENT}(?:${FLOW_PLAIN_CONT})*${FLOW_SCALAR_END}`;
const BLOCK_CLOSING_QUOTE = String.raw`"(?=[ \t]*(?:$|[,;}\]\r\n]))`;
const ESCAPED_CLOSING_QUOTE = String.raw`\\["'](?=[ \t]*(?:$|[,;}\]\r\n]))`;
const BLOCK_LINE_END = String.raw`(?=[ \t]+#|[ \t]*(?:$|[\r\n]|${BLOCK_CLOSING_QUOTE}|\\[nrt"']|[,;][ \t]+${BLOCK_INLINE_PAIR_LOOKAHEAD}))`;
const BLOCK_REDACTED_END = String.raw`(?=[ \t]+#|[ \t]*(?:$|[\r\n]|${BLOCK_CLOSING_QUOTE}|\\[nrt"']|[,;][ \t]*(?:$|[\r\n]|#)|[,;][ \t]+[A-Za-z0-9_."'-]+[ \t]*[:=]))`;
const BLOCK_EXEMPT_LITERAL = String.raw`(?:null|true|false|undefined|none|~)${BLOCK_REDACTED_END}`;
const BLOCK_ALREADY_REDACTED_OR_LITERAL = String.raw`(?:(?:"""\[REDACTED(?:_[A-Z0-9_]+)?\]"""|'''\[REDACTED(?:_[A-Z0-9_]+)?\]'''|"\[REDACTED(?:_[A-Z0-9_]+)?\]"|'\[REDACTED(?:_[A-Z0-9_]+)?\]'|\x60\[REDACTED(?:_[A-Z0-9_]+)?\]\x60|\[REDACTED(?:_[A-Z0-9_]+)?\]|""""""|''''''|""|''|\x60\x60)${BLOCK_REDACTED_END}|${BLOCK_EXEMPT_LITERAL})`;
const BLOCK_UNQUOTED_LINE_SCALAR = String.raw`(?![#{\s"'\x60|>\r\n]|\[(?!(?:REDACTED(?:_[A-Z0-9_]+)?\]))|[,;}\]][ \t]*(?:$|[\r\n]))(?:\[REDACTED(?:_[A-Z0-9_]+)?\]|\[(?!(?:REDACTED(?:_[A-Z0-9_]+)?\]))|(?![ \t]+#|[,;][ \t]+${BLOCK_INLINE_PAIR_LOOKAHEAD}|\\[nrt"']|${BLOCK_CLOSING_QUOTE})[^\r\n\[])+${BLOCK_LINE_END}`;
const ENV_INLINE_NEXT = String.raw`(?:;[ \t]*(?:[A-Za-z0-9_."'-]+[ \t]*[:=]|\{[ \t]*(?:["']|[A-Za-z0-9_.-]+[ \t]*:))|[ \t]+(?:&&|\|\||\|)(?:[ \t]|$)|[ \t]+[A-Za-z_][A-Za-z0-9_]*=)`;
const ENV_LINE_END = String.raw`(?=[ \t]+#|[ \t]*(?:$|[\r\n]|${BLOCK_CLOSING_QUOTE}|${ESCAPED_CLOSING_QUOTE}|\\[nrt])|${ENV_INLINE_NEXT})`;
const ENV_ALREADY_REDACTED_OR_LITERAL = String.raw`(?:(?:"""\[REDACTED(?:_[A-Z0-9_]+)?\]"""|'''\[REDACTED(?:_[A-Z0-9_]+)?\]'''|"\[REDACTED(?:_[A-Z0-9_]+)?\]"|'\[REDACTED(?:_[A-Z0-9_]+)?\]'|\x60\[REDACTED(?:_[A-Z0-9_]+)?\]\x60|\[REDACTED(?:_[A-Z0-9_]+)?\]|""""""|''''''|""|''|\x60\x60|null|true|false|undefined|none|~)${ENV_LINE_END})`;

const AUTH_HEADER_KEY = String.raw`(?:Proxy|(?:[A-Za-z0-9_.-]+[_-]))?Authorization`;
const AUTH_WORD_CS = String.raw`[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]`;
const AUTH_HEADER_KEY_CS = String.raw`(?:[Pp][Rr][Oo][Xx][Yy]|(?:[A-Za-z0-9_.-]+[_-]))?${AUTH_WORD_CS}`;
const AUTH_HEADER_KEY_STRICT = String.raw`(?:(?:[Pp][Rr][Oo][Xx][Yy]|(?:[A-Za-z0-9_.-]+[_-]))${AUTH_WORD_CS}|(?!authorization\b)${AUTH_WORD_CS})`;
const AUTH_KNOWN_SCHEME_CS = String.raw`(?:[Bb]earer|[Bb]asic|[Tt]oken|[Dd][Pp]o[Pp]|[Dd]igest|[Oo][Aa]uth|[Hh]awk|[Mm]utual|HOBA|hoba|[Nn]egotiate|NTLM|ntlm|GNAP|gnap|[Vv]apid|[Cc]oncealed|[Pp]rivate[Tt]oken|[Ss]hared[Kk]ey(?:[Ll]ite)?|[Aa]pi[Kk]ey|[Aa]pi-[Kk]ey|[Kk]ey|[Bb]ot|AWS|aws|AWS4-HMAC-SHA256|HMAC|hmac|[Ss]ignature|[Nn]ewauth|SCRAM-SHA-(?:1|256))`;
const AUTH_PROSE_LEAD_CS = String.raw`(?:[Oo]wner|[Hh]uman|[Mm]aintainer|[Oo]perator|[Aa]dmin|[Uu]ser|[Cc]ustomer|[Cc]lient|[Aa]gent|[Ee]xplicit|[Ss]tanding|[Pp]rior|[Mm]anual|[Aa]utomatic|[Rr]outine|[Nn]ew|[Ff]resh|[Cc]urrent|[Ee]xisting|[Vv]alid|[Ii]nvalid|[Mm]issing|[Pp]ending|[Rr]equired|[Oo]ptional|[Mm]andatory|[Nn]ot|[Nn]o|[Nn]one|[Nn]ull|[Tt]rue|[Ff]alse|[Uu]ndefined|[Gg]ranted|[Dd]enied|[Aa]pproved|[Rr]ejected|[Bb]locked|[Aa]llowed|[Ee]nabled|[Dd]isabled|[Nn]eeded|[Ss]kipped|[Cc]omplete|[Cc]ompleted|[Vv]erified|[Uu]nverified|[Cc]hecked|[Pp]assed|[Ff]ailed|[Cc]lean|[Ss]coped|[Gg]ate|[Gg]ated|[Ss]ee|[Pp]er|[Uu]nder|[Ww]ith|[Ww]ithout|[Bb]efore|[Aa]fter|[Ff]or|[Oo]n|[Ii]n|[Bb]y|[Tt]o|[Oo]f|[Ii]s|[Ww]as|[Aa]re|[Ww]ere)`;
const AUTH_PROSE_BEFORE_KEY_CS = String.raw`(?<!\b(?:[Oo]wner|[Hh]uman|[Mm]aintainer|[Oo]perator|[Aa]dmin|[Uu]ser|[Ee]xplicit|[Ss]tanding|[Pp]rior|[Ww]ithout|[Mm]issing|[Pp]ending|[Ww]rite|[Pp]ush|[Mm]erge|[Dd]eploy|[Aa]ccount|[Dd]evice|[Ss]ession|desktop-app|[Ff]ingerprint)[ \t]+)`;
const AUTH_NON_SECRET_SINGLE_CS = String.raw`(?:[Nn]ull|[Tt]rue|[Ff]alse|[Uu]ndefined|[Nn]one|~|(?:[A-Za-z]+-)+(?:gated|only|approved|goal|merge|check|safe|free))(?=$|[\s"',;\\}\]\x60\r\n])`;
const AUTH_NON_CRED_HEADER_NAME = String.raw`(?:Content-Type|Content-Length|Content-Encoding|Content-Disposition|Content-Language|Accept|Accept-[A-Za-z-]+|User-Agent|Origin|Referer|Host|Connection|Upgrade|Cache-Control|Pragma|Expires|If-[A-Za-z-]+|ETag|Vary|Allow|Location|Server|Date|Age|Range|TE|Trailer|Transfer-Encoding|Via|Warning|X-Requested-With|X-Request-Id|X-Correlation-Id|X-Forwarded-(?:For|Proto|Host|Port))`;
const AUTH_PROSE_CONT_STOP = String.raw`(?:[Tt]o|[Ii]n|[Oo]n|[Aa]t|[Bb]y|[Ff]or|[Ff]rom|[Ww]ith|[Ii]nto|[Oo]ver|[Aa]fter|[Bb]efore|[Aa]nd|[Oo]r|[Bb]ut|[Tt]hen|[Ss]o|[Ww]hich|retains|failed|succeeded|returned|against|via|when|while|where|during|using)`;
const AUTH_PARAM_VALUE = String.raw`(?:\\"(?:\\\\\\"|[^"\\\r\n]|\\(?![rn"']))*\\"|\\'(?:\\\\\\'|[^'\\\r\n]|\\(?![rn"']))*\\'|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|''|[^'\\\r\n])*'|(?!(?:;[ \t]))[^\s"',\\}\]\x60\r\n]+|(?=[ \t]*,[ \t]*[A-Za-z0-9!#$%&*+.^_|~-]+[ \t]*=))`;
const AUTH_SINGLE_PARAM = String.raw`(?:[A-Za-z0-9!#$%&*+.^_|~-]+|\[REDACTED(?:_[A-Z0-9_]+)?\])[ \t]*=[ \t]*${AUTH_PARAM_VALUE}`;
const AUTH_BARE_OR_QUOTED_ITEM = String.raw`(?![A-Za-z0-9_."'-]+[ \t]*:)(?:\\"(?:\\\\\\"|[^"\\\r\n]|\\(?![rn"']))+\\"|\\'(?:\\\\\\'|[^'\\\r\n]|\\(?![rn"']))+\\'|"(?:\\.|[^"\\\r\n])+"|'(?:\\.|''|[^'\\\r\n])+'|\[REDACTED(?:_[A-Z0-9_]+)?\]|[A-Za-z0-9!#$%&*+.^_|~/-]+=*)`;
const AUTH_TRAILING_CRED_ITEM = String.raw`(?![A-Za-z0-9_."'-]+[ \t]*:)(?!${AUTH_PROSE_CONT_STOP}\b)(?:\\"(?:\\\\\\"|[^"\\\r\n]|\\(?![rn"']))+\\"|\\'(?:\\\\\\'|[^'\\\r\n]|\\(?![rn"']))+\\'|"(?:\\.|[^"\\\r\n])+"|'(?:\\.|''|[^'\\\r\n])+'|(?=[A-Za-z0-9._~+/=-]*(?:[0-9A-Z_~+/=.-])|[a-z]{8,})[A-Za-z0-9._~+/=-]{4,})`;
const AUTH_SCHEME_TOKEN = String.raw`(?:[A-Za-z][A-Za-z0-9!#$%&*+.^_|~-]{0,31}|\[REDACTED(?:_[A-Z0-9_]+)?\])`;
const AUTH_PARAM_CONT_SEP = String.raw`(?:[ \t]*,[ \t]*(?:\r?\n[ \t]+)?)+|[ \t]*;[ \t]+|[ \t]+`;
const AUTH_PARAM_TAIL = String.raw`(?:(?:${AUTH_PARAM_CONT_SEP})${AUTH_SINGLE_PARAM}|(?:[ \t]*,[ \t]*)+${AUTH_TRAILING_CRED_ITEM})*`;
const AUTH_PARAM_LIST = String.raw`(?:${AUTH_SCHEME_TOKEN}[ \t]+(?:,[ \t]*)*)?(?:${AUTH_SINGLE_PARAM}|${AUTH_BARE_OR_QUOTED_ITEM}(?:[ \t]*,[ \t]*(?:\r?\n[ \t]+)?)+${AUTH_SINGLE_PARAM})${AUTH_PARAM_TAIL}`;
const AUTH_MULTI_TOKEN_CONT = String.raw`(?:[ \t]+(?!${AUTH_PROSE_CONT_STOP}\b)(?=[A-Za-z0-9._~+/=:-]*(?:[0-9A-Z_~+/=:-]|\.[A-Za-z0-9])|[A-Za-z]{8,})[^\s"',;\\}\]\x60\r\n]{2,})*`;
const AUTH_CRED_TOKEN = String.raw`(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?=[ \t]*(?:$|[\r\n"',;}\]\x60]|\\["'rn])))(?:\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]+)?(?:"(?:\\.|[^"\\\r\n])+"|'(?:\\.|''|[^'\\\r\n])+'|[^\s"',;\\}\]\x60\r\n]{2,}${AUTH_MULTI_TOKEN_CONT})`;
const AUTH_CRED_TOKEN_LOWER_KEY = String.raw`(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?=[ \t]*(?:$|[\r\n"',;}\]\x60]|\\["'rn])))(?:\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]+)?(?:"(?:\\.|[^"\\\r\n])+"|'(?:\\.|''|[^'\\\r\n])+'|(?=[A-Za-z0-9._~+/=:-]*(?:[0-9A-Z_~+/=:-]|\.[A-Za-z0-9])|[a-z]{8,})[^\s"',;\\}\]\x60\r\n]{2,}${AUTH_MULTI_TOKEN_CONT})`;
const AUTH_REDACTED_PARTIAL_TAIL = String.raw`\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]+(?!${AUTH_PROSE_CONT_STOP}\b)(?=[A-Za-z0-9._~+/=:-]*(?:[0-9A-Z_~+/=:-]|\.[A-Za-z0-9])|[A-Za-z]{8,})[^\s"',;\\}\]\x60\r\n]{2,}${AUTH_MULTI_TOKEN_CONT}`;
const AUTH_CLEAN_REDACTED_END = String.raw`(?=[ \t]*(?:$|[\r\n"'\}\]\x60]|\\["'rn]|[,;](?![ \t]*(?:\r?\n[ \t]+)?${AUTH_SINGLE_PARAM})))`;
const AUTH_SINGLE_RAW_TOKEN = String.raw`(?!${AUTH_PROSE_LEAD_CS}\b)(?!${AUTH_NON_SECRET_SINGLE_CS})(?=[A-Za-z0-9._~+/=-]*(?:[0-9A-Z_~+/=.]|-[A-Za-z0-9])|[a-z]{12,})[A-Za-z0-9._~+/=-]{6,}(?=$|[\s"',;\\}\]\x60\r\n])`;

const COOKIE_HEADER_KEY = String.raw`(?:Set-|X-|[A-Za-z0-9_.-]+[_-])?Cookies?`;
const COOKIE_CLEAN_REDACTED = String.raw`\[REDACTED(?:_[A-Z0-9_]+)?\](?=\s*(?:$|[\r\n]|["']|\\["'rn]|[}\]]\s*(?:$|[,}\]\r\n])))`;
const COOKIE_VALUE_BODY = String.raw`(?:=(?:\\"[^"\\\r\n]*\\"|\\'[^'\\\r\n]*\\'|"[^"\r\n]*"|'[^'\r\n]*')|[^"'\\}\]\r\n])+`;

const NON_SECRET_PASS_KEY = String.raw`(?:[A-Za-z0-9_.-]*(?:by|pre|post|first|second|third|next|prev|previous|last|final|full|single|multi|auto|review|test|lint|check|build|render|compile|opt|clean|steered|compass|trespass|surpass|over|under|per)|re)[_-]?pass`;
const PASS_PROSE_PREFIX = String.raw`(?:(?:in|during|after|before|for|on)[ \t]+(?:the|this|each|every)|each|every|next|prev|previous|prior|first|second|third|last|final|full|single|multi|initial|scheduled|nightly|auto|review|verification|test|lint|check|build|render|compile|job)`;
const STANDALONE_PASS_PROSE_GUARD = String.raw`(?<!\b(?:const|let|var|${PASS_PROSE_PREFIX})[ \t]+)`;
const STANDALONE_YAML_PASS_PROSE_GUARD = String.raw`(?<!\b${PASS_PROSE_PREFIX}[ \t]+)`;
const COMPOUND_PASS_KEY = String.raw`(?!${NON_SECRET_PASS_KEY}\b)(?:(?:(?!non[_-])[A-Za-z0-9]+[_-]+)+pass|(?:(?!non[_-])[A-Za-z0-9]+[_-]+)*[A-Za-z0-9]+Pass)`;

const SECRET_FIELD_KEY = String.raw`(?:(?:(?!non[_-])[A-Za-z0-9_.-]+[_-])?(?:api[_-]?key|secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|bearer[_-]?token|service[_-]?account[_-]?token|csrf[_-]?token|client[_-]?secret|webhook[_-]?url|password|passwd|pwd|passphrase|private[_-]?key|session[_-]?key|account[_-]?key|shared[_-]?access[_-]?key|shared[_-]?access[_-]?signature|cookies?|set[_-]?cookies?|authorization|proxy[_-]?authorization|(?!non[_-])[A-Za-z0-9_.-]*(?:secret|password|passwd|passphrase|cookies?|authorization)|(?!non[_-])[A-Za-z0-9_.-]+(?:[_-](?:key|token|pwd|webhook[_-]?url|signature(?:[_-]\d+)?)|Token|ApiKey|PrivateKey|SecretKey|SessionKey|SigningKey|AccessKey|ClientKey|AuthKey|HmacKey|AppKey|MasterKey|EncryptionKey|AccountKey|SubscriptionKey|FunctionsKey|WebhookKey|WebhookUrl|ServiceKey))|(?!${NON_SECRET_PASS_KEY}\b)(?!non[_-])[A-Za-z0-9_.-]*pass)`;
const BARE_SECRET_KEY_CORE = String.raw`(?:(?:(?!non[_-])[A-Za-z0-9]+[_-]+)*(?:api[_-]?key|secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|bearer[_-]?token|service[_-]?account[_-]?token|csrf[_-]?token|client[_-]?secret|webhook[_-]?url|password|passwd|pwd|passphrase|private[_-]?key|secret[_-]?key|access[_-]?key|session[_-]?key|signing[_-]?key|account[_-]?key|master[_-]?key|encryption[_-]?key|subscription[_-]?key|functions[_-]?key|auth[_-]?key|client[_-]?key|service[_-]?key|license[_-]?key|webhook[_-]?key|shared[_-]?access[_-]?key|shared[_-]?access[_-]?signature)|${COMPOUND_PASS_KEY}|(?:(?!non[_-])[A-Za-z0-9]+[_-]+)+signature(?:[_-]\d+)?|(?:(?!non[_-])[A-Za-z0-9]+[_-]+)*[A-Za-z0-9]+(?:Secret|Password|Passwd|Pwd|Passphrase|Token|ApiKey|PrivateKey|SecretKey|SessionKey|SigningKey|AccessKey|ClientKey|AuthKey|HmacKey|AppKey|AccountKey|MasterKey|EncryptionKey|SubscriptionKey|FunctionsKey|WebhookKey|WebhookUrl|ServiceKey))`;
const BARE_SECRET_KEY = String.raw`(?:${BARE_SECRET_KEY_CORE}|${STANDALONE_PASS_PROSE_GUARD}pass)`;

const UPPER_NON_SECRET_PASS = String.raw`(?:[A-Z0-9_]*BY|[A-Z0-9_]*PRE|POST|RE|FIRST|SECOND|THIRD|NEXT|PREV|PREVIOUS|LAST|FINAL|FULL|SINGLE|MULTI|[A-Z0-9_]*AUTO|REVIEW|TEST|LINT|CHECK|BUILD|RENDER|COMPILE|OPT|CLEAN|STEERED|COMPASS|TRESPASS|SURPASS|OVER|UNDER|[A-Z0-9_]*PER)_?PASS`;
const UPPER_SECRET_KEY = String.raw`(?:(?!NON[_-])(?!${UPPER_NON_SECRET_PASS}\b)[A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET|_WEBHOOK_URL|_PASSWORD|_PASSWD|_PWD|_PASSPHRASE|_PASS)|TOKEN|SECRET|WEBHOOK_URL|PASSWORD|PASSWD|PWD|PASSPHRASE|PASS)`;
const BLOCK_SECRET_KEY = String.raw`(?:${BARE_SECRET_KEY_CORE}|${STANDALONE_YAML_PASS_PROSE_GUARD}pass|${UPPER_SECRET_KEY})`;
const YAML_SECRET_KEY = BLOCK_SECRET_KEY;
const CLI_SECRET_FLAG = String.raw`(?:(?!${NON_SECRET_PASS_KEY}\b)(?:(?!non-)[a-z0-9]+-)*(?:api-key|client-secret|access-token|refresh-token|auth-token|bearer-token|oauth2-bearer|id-token|private-key|secret-key|subscription-key|signing-key|webhook-secret|webhook-url|password|passwd|passphrase|pass)|token|secret)`;
const SHORT_AUTH_FLAG_GUARD = String.raw`(?<!\b(?:date|sed|git|wget|awk|cut)\b(?:(?![\r\n;|&]|\bcurl\b)[\s\S]){0,120}|\benv(?:[ \t]+|\\*["'\x60]\s*,\s*\\*["'\x60]))`;
const CURL_BUNDLED_SHORT_U = String.raw`(?<=\bcurl\b(?:\\\r?\n|[^\r\n;|&]){0,240}[\s"'\[,(])-[sSfLkivIgNOJq46]+(?:u|U)`;
const SHORT_AUTH_U = String.raw`(?:${SHORT_AUTH_FLAG_GUARD}-(?:u|U)|${CURL_BUNDLED_SHORT_U})`;
const LONG_AUTH_USER_FLAG = String.raw`(?:--user|--proxy-user|--auth)`;
const SEQ_NEXT_LINE = String.raw`\r?\n(?:[ \t]*\r?\n)*\2[ \t]{2,}(?=\S)(?![{\[#]|-(?:[ \t]|$|\r?\n)|${YAML_KEY_LOOKAHEAD})`;
const MAP_NEXT_LINE = String.raw`\r?\n(?:[ \t]*\r?\n)*\2[ \t]+(?=\S)(?![{\[#]|-(?:[ \t]|$|\r?\n)|${YAML_KEY_LOOKAHEAD})`;
const SEQ_PLAIN_CONT = String.raw`(?:[ \t]+#[^\r\n]*)?\r?\n(?:[ \t]*\r?\n)*\2[ \t]{2,}(?=\S)(?![#]|-(?:[ \t]|$|\r?\n)|${YAML_KEY_LOOKAHEAD})`;
const MAP_PLAIN_CONT = String.raw`(?:[ \t]+#[^\r\n]*)?\r?\n(?:[ \t]*\r?\n)*\2[ \t]+(?=\S)(?![#]|-(?:[ \t]|$|\r?\n)|${YAML_KEY_LOOKAHEAD})`;

const ESCAPED_ALREADY_REDACTED_OR_LITERAL_DQ = String.raw`(?:\[REDACTED(?:_[A-Z0-9_]+)?\]\\"|\\")`;
const ESCAPED_ALREADY_REDACTED_OR_LITERAL_SQ = String.raw`(?:\[REDACTED(?:_[A-Z0-9_]+)?\]\\'|\\')`;
const DOUBLE_ESCAPED_ALREADY_REDACTED_DQ = String.raw`(?:\[REDACTED(?:_[A-Z0-9_]+)?\]\\\\\\"|\\\\\\")`;
const ESCAPED_WS = String.raw`(?:\s|\\[nrt])*`;
const ESCAPED_BARE_SECRET_4 = String.raw`(?:${NON_DELIM_COMMA_OR_SEMI}|${NON_DELIM_AMP}|[^\s"',;&\\}\]\r\n]){4,}`;

const BLOCK_COMMENT_ATOMIC = String.raw`\/\*(?:[^*]|\*(?!\/))*\*\/`;
const LINE_COMMENT_ATOMIC = String.raw`(?:\/\/|#)[^\r\n]*(?=$|[\r\n])`;
const WS_OR_COMMENT = String.raw`(?:\s+(?!\s)|${BLOCK_COMMENT_ATOMIC}|${LINE_COMMENT_ATOMIC})*`;
const JS_QUOTED_STR = String.raw`(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|''|[^'\\\r\n])*'(?!')|\x60(?:\\.|[^\x60\\\r\n])*\x60)`;
const HEADER_ARRAY_FLAT_UNIT = String.raw`(?:${JS_QUOTED_STR}|${BLOCK_COMMENT_ATOMIC}|${LINE_COMMENT_ATOMIC}|\/(?![*/])|\(|[^\[\]{}("'\x60/#]+(?![^\[\]{}("'\x60/#]))`;
const HEADER_ARRAY_OUTER_UNIT = String.raw`(?:\[(?:${HEADER_ARRAY_FLAT_UNIT})*\]|${HEADER_ARRAY_FLAT_UNIT})`;
const HEADER_TUPLE_SECRET_KEY = String.raw`(?:"(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})"|'(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})'|\x60(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})\x60)`;
const HEADER_TUPLE_DIRTY_VAL = String.raw`(?:"(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*")(?![ \t]*${EXEMPT_LITERAL}[ \t]*")(?:\\.|[^"\\\r\n])+"|'(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*'(?!'))(?![ \t]*${EXEMPT_LITERAL}[ \t]*'(?!'))(?:\\.|''|[^'\\\r\n])+'|\x60(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\x60)(?![ \t]*${EXEMPT_LITERAL}[ \t]*\x60)(?:\\.|[^\x60\\\r\n])+\x60)`;
const DIRTY_HEADER_TUPLE_LOOKAHEAD = String.raw`[\[(]${WS_OR_COMMENT}${HEADER_TUPLE_SECRET_KEY}${WS_OR_COMMENT},${WS_OR_COMMENT}${HEADER_TUPLE_DIRTY_VAL}${WS_OR_COMMENT}[\])]`;
const SINGLE_SECRET_HEADER_TUPLE_RE = new RegExp(
  String.raw`([\[(]${WS_OR_COMMENT}(["'\x60])(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})\2${WS_OR_COMMENT},${WS_OR_COMMENT})(["'\x60])(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\3(?!(?![\x60"])\3))(?![ \t]*${EXEMPT_LITERAL}[ \t]*\3(?!(?![\x60"])\3))(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])+\3(${WS_OR_COMMENT}[\])])`,
  "gi",
);

const ESC_LINE_COMMENT_ATOMIC = String.raw`(?:\/\/|#)(?:(?!\\[rn])[^\r\n])*(?=$|[\r\n]|\\[rn])`;
const ESC_WS_OR_COMMENT = String.raw`(?:\s+(?!\s)|\\[nrt]|${BLOCK_COMMENT_ATOMIC}|${ESC_LINE_COMMENT_ATOMIC})*`;
const ESC_JS_QUOTED_STR = String.raw`(?:\\"(?:\\\\\\"|[^\\\r\n]|\\(?![rn"']))*\\"|\\'(?:\\\\\\'|[^\\\r\n]|\\(?![rn"']))*\\')`;
const ESC_HEADER_ARRAY_FLAT_UNIT = String.raw`(?:${ESC_JS_QUOTED_STR}|\\[nrt]|${BLOCK_COMMENT_ATOMIC}|${ESC_LINE_COMMENT_ATOMIC}|\/(?![*/])|\(|[^\[\]{}("'/#\\]+(?![^\[\]{}("'/#\\]))`;
const ESC_HEADER_ARRAY_OUTER_UNIT = String.raw`(?:\[(?:${ESC_HEADER_ARRAY_FLAT_UNIT})*\]|${ESC_HEADER_ARRAY_FLAT_UNIT})`;
const ESC_HEADER_TUPLE_SECRET_KEY = String.raw`(?:\\"(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})\\"|\\'(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})\\')`;
const ESC_HEADER_TUPLE_DIRTY_VAL = String.raw`(?:\\"(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\\")(?![ \t]*${ESCAPED_EXEMPT_LITERAL}[ \t]*\\")(?:\\\\\\"|[^\\\r\n]|\\(?![rn"']))+\\"|\\'(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\\')(?![ \t]*${ESCAPED_EXEMPT_LITERAL}[ \t]*\\')(?:\\\\\\'|''|[^\\\r\n]|\\(?![rn"']))+\\')`;
const ESC_DIRTY_HEADER_TUPLE_LOOKAHEAD = String.raw`[\[(]${ESC_WS_OR_COMMENT}${ESC_HEADER_TUPLE_SECRET_KEY}${ESC_WS_OR_COMMENT},${ESC_WS_OR_COMMENT}${ESC_HEADER_TUPLE_DIRTY_VAL}${ESC_WS_OR_COMMENT}[\])]`;
const ESC_SINGLE_SECRET_HEADER_TUPLE_RE = new RegExp(
  String.raw`([\[(]${ESC_WS_OR_COMMENT}(\\"|\\')(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})\2${ESC_WS_OR_COMMENT},${ESC_WS_OR_COMMENT})(\\"|\\')(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\3)(?![ \t]*${ESCAPED_EXEMPT_LITERAL}[ \t]*\3)(?:\\\\\\"|\\\\\\'|''|[^\\\r\n]|\\(?![rn"']))+\3(${ESC_WS_OR_COMMENT}[\])])`,
  "gi",
);

// One ordered table drives both scrubbing and detection. Family names are
// fixed diagnostic codes and can recur without changing rule precedence.
const SECRET_RULES = [];
const SECRET_RULE_FAMILIES = new Set();

function addRules(family, rules) {
  SECRET_RULE_FAMILIES.add(family);
  for (const [pattern, replacement] of rules) SECRET_RULES.push([pattern, replacement, family]);
}

export function isSecretRuleFamily(value) {
  return SECRET_RULE_FAMILIES.has(value);
}

addRules("pem", [
  [/-----BEGIN [A-Z0-9 .#/_+-]+-----[\s\S]*?(?:-----END [A-Z0-9 .#/_+-]+-----|$)/g, "[REDACTED_PEM]"],
  [/---- BEGIN SSH2 [A-Z0-9 _-]+ ----[\s\S]*?(?:---- END SSH2 [A-Z0-9 _-]+ ----|$)/g, "[REDACTED_PEM]"],
]);
addRules("escaped_field", [
  // Depth-2 escaped JSON (`\\\"key\\\":\\\"val\\\"`) for all structured secret field keys
  [
    new RegExp(
      String.raw`(\\\\\\"${SECRET_FIELD_KEY}\\\\\\"${ESCAPED_WS}:${ESCAPED_WS})(?:\\\\\\"(?!${DOUBLE_ESCAPED_ALREADY_REDACTED_DQ})(?:\\\\\\\\\\\\\\\\|\\\\\\\\\\\\\\"|\\\\\\\\[^"\\\r\n]|\\\\[^"\\\r\n]|[^"\\\r\n])+\\\\\\"?|(?!${ESCAPED_EXEMPT_LITERAL}|\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\\}\]\r\n]|${DELIM_COMMA_OR_SEMI}|${DELIM_AMP}))${ESCAPED_BARE_SECRET_4})`,
      "gi",
    ),
    '$1\\\\\\"[REDACTED]\\\\\\"',
  ],
  // Depth-1 escaped JSON (`\"key\":\"val\"` and `\'key\':\'val\'`) for all structured secret field keys
  [
    new RegExp(
      String.raw`(\\"${SECRET_FIELD_KEY}\\"${ESCAPED_WS}:${ESCAPED_WS})(?:\\"(?!${ESCAPED_ALREADY_REDACTED_OR_LITERAL_DQ})(?:\\\\\\\\|\\\\\\"|\\\\[^"\\\r\n]|\\[^"\\\r\n]|[^"\\\r\n])+\\"?|(?!${ESCAPED_EXEMPT_LITERAL}|\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\\}\]\r\n]|${DELIM_COMMA_OR_SEMI}|${DELIM_AMP}))${ESCAPED_BARE_SECRET_4})`,
      "gi",
    ),
    '$1\\"[REDACTED]\\"',
  ],
  [
    new RegExp(
      String.raw`(\\'${SECRET_FIELD_KEY}\\'${ESCAPED_WS}:${ESCAPED_WS})(?:\\'(?!${ESCAPED_ALREADY_REDACTED_OR_LITERAL_SQ})(?:\\\\\\\\|\\\\\\'|\\\\[^'\\\r\n]|\\[^'\\\r\n]|[^'\\\r\n])+\\'?|(?!${ESCAPED_EXEMPT_LITERAL}|\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\\}\]\r\n]|${DELIM_COMMA_OR_SEMI}|${DELIM_AMP}))${ESCAPED_BARE_SECRET_4})`,
      "gi",
    ),
    "$1\\'[REDACTED]\\'",
  ],
]);
addRules("header", [
  // JSON / escaped-JSON array of Set-Cookie / Cookie strings (`{"set-cookie": ["a=1; Path=/", "sid=sec; HttpOnly"]}`)
  [
    new RegExp(
      String.raw`((\\*["']?)\b(${COOKIE_HEADER_KEY})\b\2${ESCAPED_WS}:${ESCAPED_WS}\[)(?=\s*\\*["'])(?!\s*\\*["']\[REDACTED(?:_[A-Z0-9_]+)?\]\\*["']\s*\])([^\]]*=[^\]]*)(\])`,
      "gi",
    ),
    (_m, prefix, q) => {
      const elemQuote = q || '"';
      return `${prefix}${elemQuote}[REDACTED]${elemQuote}]`;
    },
  ],
  // Authorization & Cookie tuple / headers.set("Authorization"|"Cookie", "...") forms
  [
    new RegExp(
      String.raw`((?<!(?:allow|allowed|cors|expose|exposed)[_-]?headers["'\x60]?\s*[:=]\s*)[\[(]\s*(["'\x60])${AUTH_HEADER_KEY}\2\s*,\s*)(["'\x60])(?![ \t]*(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\3(?!(?![\x60"])\3))(?![ \t]*(?:${EXEMPT_LITERAL}|${AUTH_NON_CRED_HEADER_NAME})[ \t]*\3(?!(?![\x60"])\3))(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])+\3(?=\s*[\])])`,
      "gi",
    ),
    (_m, prefix, _kQuote, vQuote) => `${prefix}${vQuote}[REDACTED]${vQuote}`,
  ],
  [
    new RegExp(
      String.raw`((["'\x60])${COOKIE_HEADER_KEY}\2\s*,\s*)(["'\x60])(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\3(?!(?![\x60"])\3))(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])*=(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])*\3`,
      "gi",
    ),
    (_m, prefix, _kQuote, vQuote) => `${prefix}${vQuote}[REDACTED]${vQuote}`,
  ],
  // Method-call header & key-value setters (`headers.set("X-API-Key", "...")`, `params.append("api_key", "...")`, `localStorage.setItem("token", `...`)`)
  [
    new RegExp(
      String.raw`((?:\.\s*(?:set|append|add|setItem|setdefault|putenv|setProperty)|\.headers?|\b(?:set|add)Header|\bputenv)\s*\(\s*(["'\x60])(?:${SECRET_FIELD_KEY}|${UPPER_SECRET_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})\2\s*,\s*)(["'\x60])(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\3(?!(?![\x60"])\3))(?![ \t]*${EXEMPT_LITERAL}[ \t]*\3(?!(?![\x60"])\3))(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])+\3`,
      "gi",
    ),
    (_m, prefix, _kQuote, vQuote) => `${prefix}${vQuote}[REDACTED]${vQuote}`,
  ],
  // Fetch / Headers constructor & 2D header tuple arrays (including inline comments & spreads) — scrubs EVERY credential tuple in one pass
  [
    new RegExp(
      String.raw`\[(?=(?:(?!${DIRTY_HEADER_TUPLE_LOOKAHEAD})${HEADER_ARRAY_OUTER_UNIT})*${DIRTY_HEADER_TUPLE_LOOKAHEAD})(?:${HEADER_ARRAY_OUTER_UNIT})*\]`,
      "gi",
    ),
    (full) =>
      full.replace(
        SINGLE_SECRET_HEADER_TUPLE_RE,
        (_m, prefix, _kQuote, vQuote, suffix) => `${prefix}${vQuote}[REDACTED]${vQuote}${suffix}`,
      ),
  ],
  [
    new RegExp(
      String.raw`(?:Headers\s*\(${WS_OR_COMMENT}\[|\[(?=${WS_OR_COMMENT}\[))(?=(?:(?!${DIRTY_HEADER_TUPLE_LOOKAHEAD})${HEADER_ARRAY_OUTER_UNIT})*${DIRTY_HEADER_TUPLE_LOOKAHEAD})(?:${HEADER_ARRAY_OUTER_UNIT})*(?:\]|$)`,
      "gi",
    ),
    (full) =>
      full.replace(
        SINGLE_SECRET_HEADER_TUPLE_RE,
        (_m, prefix, _kQuote, vQuote, suffix) => `${prefix}${vQuote}[REDACTED]${vQuote}${suffix}`,
      ),
  ],
  [
    new RegExp(
      String.raw`\[(?=(?:(?!${ESC_DIRTY_HEADER_TUPLE_LOOKAHEAD})${ESC_HEADER_ARRAY_OUTER_UNIT})*${ESC_DIRTY_HEADER_TUPLE_LOOKAHEAD})(?:${ESC_HEADER_ARRAY_OUTER_UNIT})*\]`,
      "gi",
    ),
    (full) =>
      full.replace(
        ESC_SINGLE_SECRET_HEADER_TUPLE_RE,
        (_m, prefix, _kQuote, vQuote, suffix) => `${prefix}${vQuote}[REDACTED]${vQuote}${suffix}`,
      ),
  ],
  [
    new RegExp(
      String.raw`(?:Headers\s*\(${ESC_WS_OR_COMMENT}\[|\[(?=${ESC_WS_OR_COMMENT}\[))(?=(?:(?!${ESC_DIRTY_HEADER_TUPLE_LOOKAHEAD})${ESC_HEADER_ARRAY_OUTER_UNIT})*${ESC_DIRTY_HEADER_TUPLE_LOOKAHEAD})(?:${ESC_HEADER_ARRAY_OUTER_UNIT})*(?:\]|$)`,
      "gi",
    ),
    (full) =>
      full.replace(
        ESC_SINGLE_SECRET_HEADER_TUPLE_RE,
        (_m, prefix, _kQuote, vQuote, suffix) => `${prefix}${vQuote}[REDACTED]${vQuote}${suffix}`,
      ),
  ],
  // Quoted HTTP Cookie / Set-Cookie header argument (`curl -H "Cookie: cart={\"a\":1}; sid=..."`, `'-H', 'Cookie: state=[1,2]; sid=...'`)
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(:=])(["'\x60])\s*(?:${COOKIE_HEADER_KEY})\s*:\s*)(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\2(?!(?![\x60"])\2))(?=(?:\\.|(?![\x60"])\2\2|(?!\2)[^\r\n])*(?:=|;\s*\S))(?:\\.|(?![\x60"])\2\2|(?!\2)[^\r\n])+\2`,
      "gi",
    ),
    (_m, prefix, q) => `${prefix}[REDACTED]${q}`,
  ],
  // CLI / array -H / --header secret, Authorization, and Cookie headers (quoted, escaped-quoted, `--header=` inside quotes, and unquoted)
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(?:-H|--header)(?:[ \t]*=[ \t]*|[ \t]*,[ \t]*|[ \t]*))(["'\x60])([ \t]*(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})[ \t]*:[ \t]*)(?![ \t]*(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\2(?!(?![\x60"])\2))(?:\\.|(?![\x60"])\2\2|(?!\2)[^\r\n])+\2`,
      "gi",
    ),
    "$1$2$3[REDACTED]$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(?:-H|--header)(?:[ \t]*=[ \t]*|[ \t]*,[ \t]*|[ \t]*))(\\"|\\')([ \t]*(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})[ \t]*:[ \t]*)(?![ \t]*(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\2)(?:\\\\\\"|\\\\\\'|''|[^\\\r\n]|\\(?!["']))+\2`,
      "gi",
    ),
    "$1$2$3[REDACTED]$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(["'\x60])[ \t]*(?:--header(?:=|[ \t]+)|-H(?:=|[ \t]*))(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})[ \t]*:[ \t]*)(?![ \t]*(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\2(?!(?![\x60"])\2))(?:\\.|(?![\x60"])\2\2|(?!\2)[^\r\n])+\2`,
      "gi",
    ),
    "$1[REDACTED]$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|\s)(?:--header(?:=|[ \t]+)|-H(?:=|[ \t]*)))((?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}|${COOKIE_HEADER_KEY})[ \t]*:)(?![ \t]*(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\x60;&|><)\]}]))((?:\\[ \t])*(?:\\[^\r\n]|[^\s"'\x60\\;&|><)\]}])+)`,
      "gi",
    ),
    "$1$2[REDACTED]",
  ],
  // Standalone quoted, template-literal & escaped-quoted HTTP secret header strings (`"X-API-Key: opaque-vendor-value"`, `"Authorization: DPoP ..."`, `` `X-API-Key: opaque-vendor-value` ``)
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(:=])(["'\x60])[ \t]*(?:${BLOCK_SECRET_KEY}|${AUTH_HEADER_KEY}(?=[ \t]*:[ \t]*(?!${AUTH_PROSE_LEAD_CS}\b)))[ \t]*:[ \t]*)(?![ \t]*(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\2(?!(?![\x60"])\2))(?![ \t]*${EXEMPT_LITERAL}[ \t]*\2(?!(?![\x60"])\2))(?:\\[^rn\r\n]|(?![\x60"])\2\2|(?!\2)[^\r\n\\]){4,}\2`,
      "gi",
    ),
    "$1[REDACTED]$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(:=])(\\"|\\')[ \t]*(?:${BLOCK_SECRET_KEY}|${AUTH_HEADER_KEY}(?=[ \t]*:[ \t]*(?!${AUTH_PROSE_LEAD_CS}\b)))[ \t]*:[ \t]*)(?![ \t]*(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\2)(?![ \t]*${ESCAPED_EXEMPT_LITERAL}[ \t]*\2)(?:\\\\\\"|\\\\\\'|''|[^\\\r\n]|\\(?![rn"'])){4,}\2`,
      "gi",
    ),
    "$1[REDACTED]$2",
  ],
  // `curl -v` / HTTP trace header lines (`> X-API-Key: ...`, `< X-Auth-Token: ...`, `> Authorization: ...`)
  [
    new RegExp(
      String.raw`((?:^|[\r\n])[ \t]*[<>][ \t]+(?:${SECRET_FIELD_KEY}|${AUTH_HEADER_KEY}))[ \t]*:[ \t]*(?![ \t]*(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*(?:$|[\r\n]))[^\r\n]+`,
      "gi",
    ),
    "$1: [REDACTED]",
  ],
]);
addRules("cli_flag", [
  // CLI secret flags (`--api-key val`, `--api-key=val`, `"--api-key=val"`, `["--api-key", "val"]`)
  [
    new RegExp(
      String.raw`((["'\x60])--${CLI_SECRET_FLAG}\2\s*,\s*)(["'\x60])(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\3(?!(?![\x60"])\3))(?!--)(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])+\3`,
      "gi",
    ),
    (_m, prefix, _fQuote, vQuote) => `${prefix}${vQuote}[REDACTED]${vQuote}`,
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(["'\x60])--${CLI_SECRET_FLAG}=)(?![ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*\2(?!(?![\x60"])\2))(?![ \t]*${EXEMPT_LITERAL}[ \t]*\2(?!(?![\x60"])\2))(?:\\.|(?![\x60"])\2\2|(?!\2)[^\r\n])+\2`,
      "gi",
    ),
    "$1[REDACTED]$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|\s)--${CLI_SECRET_FLAG}(?:=|[ \t]+))(?!--)(?![ \t]*${ALREADY_REDACTED_OR_LITERAL})(${QUOTED_SECRET}|[^\s"'\x60;&|><)\]}]{4,})`,
      "gi",
    ),
    (_m, prefix, val) => {
      const q = val.startsWith("\\`") ? "\\`" : val[0] === '"' || val[0] === "'" || val[0] === "`" ? val[0] : "";
      return q ? `${prefix}${q}[REDACTED]${q}` : `${prefix}[REDACTED]`;
    },
  ],
]);
addRules("header", [
  // Unquoted Authorization / Cookie key with quoted string value (`{Authorization: "..."}`, `{Cookie: "a=1; b=2"}`, `` const cookie = `sid=...`; ``)
  [
    new RegExp(
      String.raw`\b(${AUTH_HEADER_KEY}\s*[:=]\s*)(?!${ALREADY_REDACTED_OR_LITERAL})(${QUOTED_SECRET})`,
      "gi",
    ),
    (_m, prefix, val) => {
      const q = quoteWrap(val);
      return `${prefix}${q}[REDACTED]${q}`;
    },
  ],
  [
    new RegExp(
      String.raw`\b(${COOKIE_HEADER_KEY}\s*[:=]\s*)(?!${ALREADY_REDACTED_OR_LITERAL})(${QUOTED_SECRET})(?=\s*(?:$|[,}\]\r\n]|;\s*(?:$|[\r\n}])))`,
      "gi",
    ),
    (_m, prefix, val) => {
      const q = quoteWrap(val);
      return `${prefix}${q}[REDACTED]${q}`;
    },
  ],
]);
addRules("authorization", [
  // HTTP / YAML / curl / env / inline Authorization header across any scheme (`Authorization: DPoP ...`, `Authorization: Digest username = "alice", response = "..."`, `Authorization: raw-token`)
  [
    new RegExp(
      String.raw`(?:(\\*["'])\b(${AUTH_HEADER_KEY_CS})\1\s*:\s*(?!(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\]${AUTH_CLEAN_REDACTED_END})(?:${AUTH_PARAM_LIST}|(?!${AUTH_PROSE_LEAD_CS}\b)[A-Za-z][A-Za-z0-9!#$%&*+.^_|~-]{0,31}[ \t]+${AUTH_CRED_TOKEN}|${AUTH_REDACTED_PARTIAL_TAIL}|${AUTH_SINGLE_RAW_TOKEN})|${AUTH_PROSE_BEFORE_KEY_CS}\b(${AUTH_HEADER_KEY_STRICT})(\s*[:=]\s*)(?!(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\]${AUTH_CLEAN_REDACTED_END})(?:${AUTH_PARAM_LIST}|(?!${AUTH_PROSE_LEAD_CS}\b)[A-Za-z][A-Za-z0-9!#$%&*+.^_|~-]{0,31}[ \t]+${AUTH_CRED_TOKEN}|${AUTH_REDACTED_PARTIAL_TAIL}|${AUTH_SINGLE_RAW_TOKEN})|${AUTH_PROSE_BEFORE_KEY_CS}\b(authorization)(\s*[:=]\s*)(?!(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+)?\[REDACTED(?:_[A-Z0-9_]+)?\]${AUTH_CLEAN_REDACTED_END})(?:${AUTH_PARAM_LIST}|${AUTH_KNOWN_SCHEME_CS}[ \t]+${AUTH_CRED_TOKEN}|(?!${AUTH_PROSE_LEAD_CS}\b)[A-Za-z][A-Za-z0-9!#$%&*+.^_|~-]{1,31}[ \t]+${AUTH_CRED_TOKEN_LOWER_KEY}|${AUTH_REDACTED_PARTIAL_TAIL}|${AUTH_SINGLE_RAW_TOKEN}))`,
      "g",
    ),
    (_m, q1, k1, kStrict, sepStrict, kLower, sepLower) => {
      if (q1) return `${q1}${k1}${q1}: [REDACTED]`;
      const sep = (sepStrict || sepLower || ":").includes("=") ? "=" : ": ";
      return `${kStrict || kLower}${sep}[REDACTED]`;
    },
  ],
]);
addRules("cookie", [
  // Raw HTTP header line Cookie / Set-Cookie (`Cookie: cart={"a":[1,2]}; sessionid=...`) — scrubs full header line to EOL
  [
    new RegExp(
      String.raw`((?:^|[\r\n])[ \t]*(?:[<>][ \t]+)?(?:${COOKIE_HEADER_KEY}))\s*:\s*(?!\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*(?:$|[\r\n]))(?=(?:[^\r\n]*=|[^\s"',;\\}\]\r\n]{8,}[ \t]*(?:$|[\r\n])))[^\r\n]+`,
      "gi",
    ),
    "$1: [REDACTED]",
  ],
  // Inline HTTP / YAML / object unquoted Cookie & Set-Cookie headers — scrubs ALL semicolon-separated cookies/attributes to delimiter boundary
  [
    new RegExp(
      String.raw`(\\*["']?)\b(${COOKIE_HEADER_KEY})\1\s*[:=]\s*(?!["'\x60]|\\["'\x60])(?!${COOKIE_CLEAN_REDACTED})(?!${ESCAPED_EXEMPT_LITERAL})(?=(?:[^"'\x60\\}\]\r\n]*[=;]|[^\s"',;\x60\\}\]\r\n]{4,}\s*(?:$|["',\x60}\]\r\n]|\\["'rn])))(${COOKIE_VALUE_BODY})`,
      "gi",
    ),
    (_m, q, key) => `${q}${key}${q}: [REDACTED]`,
  ],
]);
addRules("cli_cookie", [
  // curl -b / --cookie inline cookie values (quoted, argv-array, `--cookie=...`, escaped, and unquoted; leaves cookie-jar filenames without `=` untouched)
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(?:(["'\x60])(?:--cookie|-b)\2\s*,\s*|--cookie(?:[ \t]*=[ \t]*|[ \t]+)|-b[ \t]*))(["'\x60])(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\3(?!(?![\x60"])\3))(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])*=(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])*\3`,
      "gi",
    ),
    "$1$3[REDACTED]$3",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(["'\x60])[ \t]*(?:--cookie(?:=|[ \t]+)|-b[ \t]*))(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\2(?!(?![\x60"])\2))(?:\\.|(?![\x60"])\2\2|(?!\2)[^\r\n])*=(?:\\.|(?![\x60"])\2\2|(?!\2)[^\r\n])*\2`,
      "gi",
    ),
    "$1[REDACTED]$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|\s)(?:--cookie|-b)(?:=|[ \t]+))(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[A-Za-z0-9_!#$%&'*+.^\x60|~-]+=(?:\\[^\r\n]|[^\s"'\x60\\\r\n])+`,
      "gi",
    ),
    "$1[REDACTED]",
  ],
]);
addRules("cli_auth", [
  // curl -u / --user / -U / --proxy-user / --auth inline & attached `user:password` CLI credentials (quoted with spaces/colons/POSIX `''`, `"--user=..."`, `"-ualice:pass"`, `-ualice:pass`, `-Uproxy:pass`, bundled `-sSu`, argv-array, escaped-quoted, unquoted, and empty-password PATs)
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(?:(["'\x60])(?:${LONG_AUTH_USER_FLAG}|${SHORT_AUTH_U})\2\s*,\s*|${LONG_AUTH_USER_FLAG}(?:[ \t]*=[ \t]*|[ \t]+)|${SHORT_AUTH_U}[ \t]*))(["'\x60])(?!\+[A-Za-z%])((?:\\.|(?!\3)[^:\r\n])*:(?!\/\/))(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\3(?!(?![\x60"])\3))(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])+\3`,
      "g",
    ),
    "$1$3$4[REDACTED]$3",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(["'\x60])[ \t]*(?:${LONG_AUTH_USER_FLAG}(?:=|[ \t]+)|${SHORT_AUTH_U}[ \t]*))(?!\+[A-Za-z%])((?:\\.|(?!\2)[^:\r\n])*:(?!\/\/))(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\2(?!(?![\x60"])\2))(?:\\.|(?![\x60"])\2\2|(?!\2)[^\r\n])+\2`,
      "g",
    ),
    "$1$3[REDACTED]$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(?:${LONG_AUTH_USER_FLAG}|${SHORT_AUTH_U})(?:[ \t]*=[ \t]*|[ \t]*,[ \t]*|[ \t]*))(\\"|\\')(?!\+[A-Za-z%])((?:\\\\\\"|\\\\\\'|[^:\\\r\n]|\\(?![rn"']))*:(?!\/\/|\\\/\\\/))(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\2)(?:\\\\\\"|\\\\\\'|''|[^\\\r\n]|\\(?![rn"']))+\2`,
      "g",
    ),
    "$1$2$3[REDACTED]$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s([,;])(?:${LONG_AUTH_USER_FLAG}(?:=|[ \t]+)|${SHORT_AUTH_U}[ \t]*))(?!\+[A-Za-z%])([^\s:'"\x60;&|><)\]}\\]*:(?!\/\/))(["'\x60])(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\3(?!(?![\x60"])\3)(?=$|[\s,;&|><)\]}\r\n]))(?:\\.|(?![\x60"])\3\3|(?!\3)[^\r\n])+\3(?:\\[^\r\n]|[^\s"'\x60;&|><)\]}\r\n])*`,
      "g",
    ),
    "$1$2$3[REDACTED]$3",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s([,;])(?:${LONG_AUTH_USER_FLAG}(?:=|[ \t]+)|${SHORT_AUTH_U}[ \t]*))(?!\+[A-Za-z%])([^\s:'"\x60;&|><)\]}\\]*:(?!\/\/))(?!["'\x60])(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\x60;&|><)\]}\r\n]|\\[nrt"']))(?:\\[^\r\n]|[^\s"'\x60;&|><)\]}\r\n])+`,
      "g",
    ),
    "$1$2[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(["'\x60])[ \t]*(?:${LONG_AUTH_USER_FLAG}(?:=|[ \t]+)|(?<=\bcurl\b(?:\\\r?\n|,\s*\r?\n|\[\s*\r?\n|[^\r\n;|&]){0,1024})(?:-(?:u|U)|-[sSfLkivIgNOJq46]+(?:u|U))[ \t]*))(?!\[REDACTED(?:_[A-Z0-9_]+)?\]:)([^\s:'"\x60;&|><)\]}]{4,}):\2`,
      "g",
    ),
    "$1[REDACTED]:$2",
  ],
  [
    new RegExp(
      String.raw`((?:^|[\s\[,(])(?:${LONG_AUTH_USER_FLAG}(?:[ \t]*=[ \t]*|[ \t]+)|(?<=\bcurl\b(?:\\\r?\n|,\s*\r?\n|\[\s*\r?\n|[^\r\n;|&]){0,1024})(?:-(?:u|U)|-[sSfLkivIgNOJq46]+(?:u|U))[ \t]*))(["'\x60]?)(?!\[REDACTED(?:_[A-Z0-9_]+)?\]:)([^\s:'"\x60;&|><)\]}]{4,}):(?=\2(?:$|[\s,;&|><)\]}\r\n]))\2`,
      "g",
    ),
    "$1$2[REDACTED]:$2",
  ],
]);
addRules("bearer", [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g, "Bearer [REDACTED]"],
]);
addRules("secret_reference", [
  [/"op:\/\/(?:\\.|[^"\\\r\n])+"|'op:\/\/(?:\\.|''|[^'\\\r\n])+'|\x60op:\/\/(?:\\.|[^\x60\\\r\n])+\x60/g, "[REDACTED_OP_REF]"],
  [/\bop:\/\/(?:[^\s"'`<>/]+(?: [^\s"'`<>/]+)*\/){1,3}[^\s"'`<>]+/g, "[REDACTED_OP_REF]"],
  [/\bop:\/\/[^\s"'`<>]+/g, "[REDACTED_OP_REF]"],
]);
addRules("url_credentials", [
  // Connection & service URLs across all RFC 3986 schemes (database/cache/broker/HTTP URIs and escaped slashes)
  [
    /([A-Za-z][A-Za-z0-9+.-]*:(?:\/\/|\\\/\\\/))(?!\[REDACTED_AUTH\]@)[^\s/@:"'\\\x60<>(),;\[\]{}]*:(?!\/\/|\\\/\\\/|\d+(?:[,;)\]}]|$)|\[REDACTED(?:_[A-Z0-9_]+)?\]@)[^\s/"'\\\x60<>]+@(?=[A-Za-z0-9[\]_.-])/g,
    "$1[REDACTED_AUTH]@",
  ],
]);
addRules("webhook_url", [
  // Capability & incoming-webhook URL paths (Slack services/workflows/triggers, Discord webhooks, Teams/Office365 webhook/webhookb2, Telegram bot tokens — normal `/` and escaped `\/`)
  [
    new RegExp(
      String.raw`((?:https?:(?:\/|\\\/){2})?\bhooks\.slack(?:-gov)?\.com(?::\d+)?(?:\/|\\\/)(?:services|workflows|triggers)(?:\/|\\\/))(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt]|[.?!:](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt])))(?!\{)(?:\\\/|[^\s"'\\\x60<>(),;}\]|])+?(?=[.?!:](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt])|$|[\s"'\x60<>(),;}\]|]|\\(?![\/]))`,
      "gi",
    ),
    "$1[REDACTED_WEBHOOK]",
  ],
  [
    new RegExp(
      String.raw`((?:https?:(?:\/|\\\/){2})?\b(?:(?:ptb|canary)\.)?discord(?:app)?\.com(?::\d+)?(?:\/|\\\/)api(?:(?:\/|\\\/)v\d+)?(?:\/|\\\/)webhooks(?:\/|\\\/))(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt]|[.?!:](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt])))(?!\{)(?:\\\/|[^\s"'\\\x60<>(),;}\]|])+?(?=[.?!:](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt])|$|[\s"'\x60<>(),;}\]|]|\\(?![\/]))`,
      "gi",
    ),
    "$1[REDACTED_WEBHOOK]",
  ],
  [
    new RegExp(
      String.raw`((?:https?:(?:\/|\\\/){2})?\b(?:[A-Za-z0-9.-]+\.webhook\.office\.com|outlook\.office(?:365)?\.com)(?::\d+)?(?:\/|\\\/)webhook(?:b2)?(?:\/|\\\/))(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt]|[.?!:](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt])))(?!\{)(?:\\\/|[^\s"'\\\x60<>(),;}\]|])+?(?=[.?!:](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt])|$|[\s"'\x60<>(),;}\]|]|\\(?![\/]))`,
      "gi",
    ),
    "$1[REDACTED_WEBHOOK]",
  ],
  [
    new RegExp(
      String.raw`((?:https?:(?:\/|\\\/){2})?\bapi\.telegram\.org(?::\d+)?(?:(?:\/|\\\/)file)?(?:\/|\\\/)bot)(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|\/|\\\/|[\s"'\x60<>(),;}\]|]|\\["'nrt]|[.?!:](?=$|[\s"'\x60<>(),;}\]|]|\\["'nrt])))(?:\[REDACTED(?:_[A-Z0-9_]+)?\][A-Za-z0-9_:-]+|\d+:[A-Za-z0-9_-]{8,})`,
      "gi",
    ),
    "$1[REDACTED_TOKEN]",
  ],
]);
addRules("query_parameter", [
  // URL query-string credential parameters (`?password=...`, `&api_key=...`, `&token=...`, `&sig=...`)
  [
    new RegExp(
      String.raw`([?&](?:${SECRET_FIELD_KEY}|sig|signature)=)(?!\[REDACTED(?:_[A-Z0-9_]+)?\](?=$|[&#\s"'\\\x60<>)}\]]))([^&#\s"'\\\x60<>)}\]]+)`,
      "gi",
    ),
    "$1[REDACTED]",
  ],
]);
addRules("token", [
  [/\b(?:sk-(?:ant-|proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{10,}|rk-(?:live|test)-[A-Za-z0-9_-]{10,})\b/g, "[REDACTED_SK]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, "[REDACTED_GH_TOKEN]"],
  [/\b(?:xoxe\.xox[bp]-[A-Za-z0-9_-]{8,}|xox[baprse]-[A-Za-z0-9_-]{10,}|xapp-[A-Za-z0-9_-]{10,})\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_GCP_KEY]"],
  [/\b(?:npm_[A-Za-z0-9]{12,}|ops_[A-Za-z0-9_-]{12,}|jev_[A-Za-z0-9_-]{12,}|ts_[A-Za-z0-9_-]{12,}|whsec_[A-Za-z0-9_-]{12,}|shpat_[A-Za-z0-9]{16,}|shpca_[A-Za-z0-9]{16,}|shpss_[A-Za-z0-9]{16,})\b/g, "[REDACTED_TOKEN]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
]);
addRules("structured_field", [
  // Triple-quoted single-line and multiline structured secrets (`password = """..."""`, `secret: '''...'''`)
  [
    new RegExp(
      String.raw`((?:\\*["'])?\b(?:${SECRET_FIELD_KEY})(?:\\*["'])?\s*[:=]\s*)("""|''')(?!\[REDACTED(?:_[A-Z0-9_]+)?\]\2)[\s\S]*?\2`,
      "gi",
    ),
    "$1$2[REDACTED]$2",
  ],
  // YAML block scalar values (`password: |\n  secret`, `- password: >-\n    secret`, `"api_key": |\n  secret`)
  [
    new RegExp(
      String.raw`((?:^|\r?\n)([ \t]*)-\s+(?:(["'])${SECRET_FIELD_KEY}\3|\b(?:${SECRET_FIELD_KEY}))[ \t]*:)[ \t]*[|>](?:[+-]?\d+|\d+[+-]?|[+-])?(?:[ \t]+#[^\r\n]*)?(?!\r?\n[ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*(?:\r?\n(?!(?:[ \t]*\r?\n)*(?:\2[ \t]{3,}\S|\2[ \t]{2,}(?![A-Za-z0-9_."'-]+[ \t]*:(?:[ \t]|$))\S))|$))(?:\r?\n(?:[ \t]*\r?\n)*(?:\2[ \t]{3,}\S[^\r\n]*|\2[ \t]{2,}(?![A-Za-z0-9_."'-]+[ \t]*:(?:[ \t]|$))\S[^\r\n]*))+`,
      "gi",
    ),
    (_m, prefix, _indent, q) => (q ? `${prefix} ${q}[REDACTED]${q}` : `${prefix} [REDACTED]`),
  ],
  [
    new RegExp(
      String.raw`((?:^|\r?\n)([ \t]*)(?:(["'])${SECRET_FIELD_KEY}\3|\b(?:${SECRET_FIELD_KEY}))[ \t]*:)[ \t]*[|>](?:[+-]?\d+|\d+[+-]?|[+-])?(?:[ \t]+#[^\r\n]*)?(?!\r?\n[ \t]*\[REDACTED(?:_[A-Z0-9_]+)?\][ \t]*(?:\r?\n(?!(?:[ \t]*\r?\n)*\2[ \t]+\S)|$))(?:\r?\n(?:[ \t]*\r?\n)*\2[ \t]+\S[^\r\n]*)+`,
      "gi",
    ),
    (_m, prefix, _indent, q) => (q ? `${prefix} ${q}[REDACTED]${q}` : `${prefix} [REDACTED]`),
  ],
  // YAML multiline plain/quoted scalar on next indented line (`password:\n  secret_value`, `- password:\n    "line1\n    line2"`)
  [
    new RegExp(
      String.raw`((?:^|\r?\n)([ \t]*)-\s+(?:(["'])${SECRET_FIELD_KEY}\3|\b(?:${SECRET_FIELD_KEY}))[ \t]*:)[ \t]*(?:#[^\r\n]*)?${SEQ_NEXT_LINE}(?!${BLOCK_ALREADY_REDACTED_OR_LITERAL}(?!${SEQ_NEXT_LINE}))(?:${MULTILINE_QUOTED_SECRET}|${QUOTED_SECRET}|[^\s#][^\r\n]*)(?:${SEQ_NEXT_LINE}[^\r\n]*)*`,
      "gi",
    ),
    (_m, prefix, _indent, q) => (q ? `${prefix} ${q}[REDACTED]${q}` : `${prefix} [REDACTED]`),
  ],
  [
    new RegExp(
      String.raw`((?:^|\r?\n)([ \t]*)(?:(["'])${SECRET_FIELD_KEY}\3|\b(?:${SECRET_FIELD_KEY}))[ \t]*:)[ \t]*(?:#[^\r\n]*)?${MAP_NEXT_LINE}(?!${BLOCK_ALREADY_REDACTED_OR_LITERAL}(?!${MAP_NEXT_LINE}))(?:${MULTILINE_QUOTED_SECRET}|${QUOTED_SECRET}|[^\s#][^\r\n]*)(?:${MAP_NEXT_LINE}[^\r\n]*)*`,
      "gi",
    ),
    (_m, prefix, _indent, q) => (q ? `${prefix} ${q}[REDACTED]${q}` : `${prefix} [REDACTED]`),
  ],
  // Quoted JSON / YAML / Python dict / JS template-literal structured secret keys (single-line and multiline quoted values)
  [
    new RegExp(
      String.raw`((["'\x60])${SECRET_FIELD_KEY}\2\s*:\s*)(?!${ALREADY_REDACTED_OR_LITERAL})(${MULTILINE_QUOTED_SECRET}|${QUOTED_SECRET})`,
      "gi",
    ),
    (_m, prefix, _kQuote, val) => {
      const q = quoteWrap(val);
      return `${prefix}${q}[REDACTED]${q}`;
    },
  ],
  // Unquoted YAML / .env / JS config keys with multiline quoted or template-literal values (`password: "line1\n  line2"`, `` const apiKey = `...` ``)
  [
    new RegExp(
      String.raw`(?<![A-Za-z0-9_-])(${YAML_SECRET_KEY})([ \t]*[:=][ \t]*)(?!${ALREADY_REDACTED_OR_LITERAL})(${MULTILINE_QUOTED_SECRET})`,
      "gi",
    ),
    (_m, key, sep, val) => {
      const q = quoteWrap(val);
      return `${key}${sep}${q}[REDACTED]${q}`;
    },
  ],
  // Block YAML mapping lines (including `,`/`;` punctuation and indented continuation lines: `password: correct horse\n  battery staple`)
  [
    new RegExp(
      String.raw`((?:^|\r?\n)([ \t]*)-\s+(?:(["'])${SECRET_FIELD_KEY}\3|(?:${YAML_SECRET_KEY}))[ \t]*:)[ \t]*(?!["'\x60]|[|>](?:[+-]?\d+|\d+[+-]?|[+-])?[ \t]*(?:#[^\r\n]*)?(?:$|[\r\n]|\\[rn]))(?!${BLOCK_ALREADY_REDACTED_OR_LITERAL}(?!${SEQ_PLAIN_CONT}))${BLOCK_UNQUOTED_LINE_SCALAR}(?:${SEQ_PLAIN_CONT}[^\r\n]*)*`,
      "gi",
    ),
    (_m, prefix, _indent, q) => (q ? `${prefix} ${q}[REDACTED]${q}` : `${prefix}[REDACTED]`),
  ],
  [
    new RegExp(
      String.raw`((?:^|\r?\n)([ \t]*)(?:(["'])${SECRET_FIELD_KEY}\3|(?:${YAML_SECRET_KEY}))[ \t]*:)[ \t]*(?!["'\x60]|[|>](?:[+-]?\d+|\d+[+-]?|[+-])?[ \t]*(?:#[^\r\n]*)?(?:$|[\r\n]|\\[rn]))(?!${BLOCK_ALREADY_REDACTED_OR_LITERAL}(?!${MAP_PLAIN_CONT}))${BLOCK_UNQUOTED_LINE_SCALAR}(?:${MAP_PLAIN_CONT}[^\r\n]*)*`,
      "gi",
    ),
    (_m, prefix, _indent, q) => (q ? `${prefix} ${q}[REDACTED]${q}` : `${prefix}[REDACTED]`),
  ],
]);
addRules("assignment", [
  // Standalone .env / INI / .properties lines with unquoted secret values (`PASSWORD=alpha;private_suffix`, `PASSPHRASE=correct horse,battery`)
  [
    new RegExp(
      String.raw`((?:^|[\r\n])[ \t]*(?:export[ \t]+)?(?:${BLOCK_SECRET_KEY})[ \t]*=[ \t]*)(?!${ENV_ALREADY_REDACTED_OR_LITERAL})(?![#{\s"'\x60\r\n]|\[(?!(?:REDACTED(?:_[A-Z0-9_]+)?\]))|[,;}\]][ \t]*(?:$|[\r\n]))(?:\[REDACTED(?:_[A-Z0-9_]+)?\]|\[(?!(?:REDACTED(?:_[A-Z0-9_]+)?\]))|(?![ \t]+#|\\[nrt]|${BLOCK_CLOSING_QUOTE}|${ESCAPED_CLOSING_QUOTE}|${ENV_INLINE_NEXT})[^\r\n\[])+${ENV_LINE_END}`,
      "gi",
    ),
    "$1[REDACTED]",
  ],
]);
addRules("structured_field", [
  // Flow YAML mapping entries (`{passphrase: correct horse, user: bob}`, `{"passphrase": multi word, "user": "bob"}`)
  [
    new RegExp(
      String.raw`([{,\[][ \t]*)(?:(["'])(${SECRET_FIELD_KEY})\2|(${YAML_SECRET_KEY}))[ \t]*:[ \t]*(?!${MULTILINE_QUOTED_SECRET}|${QUOTED_SECRET})(?!${FLOW_ALREADY_REDACTED_OR_LITERAL}(?!${FLOW_PLAIN_CONT}))${FLOW_UNQUOTED_YAML_SCALAR}`,
      "gi",
    ),
    (_m, lead, q, qKey, bKey) => (q ? `${lead}${q}${qKey}${q}: ${q}[REDACTED]${q}` : `${lead}${bKey}:[REDACTED]`),
  ],
  // Inline quoted structured secret keys with unquoted numeric/scalar values (`"pass": 1234`, `'api_key': 987654`)
  [
    new RegExp(
      String.raw`((["'\x60])${SECRET_FIELD_KEY}\2[ \t]*:[ \t]*)(?!${ALREADY_REDACTED_OR_LITERAL})${QUOTED_OR_BARE_SECRET_4}`,
      "gi",
    ),
    (_m, prefix, kQuote) => `${prefix}${kQuote}[REDACTED]${kQuote}`,
  ],
]);
addRules("assignment", [
  // Unquoted YAML / shell / inline config assignments (`cookie` handled above so multi-cookie `;` chains never partially redact)
  [
    new RegExp(
      String.raw`(?<![A-Za-z0-9_-])(${BARE_SECRET_KEY})[ \t]*=[ \t]*(?!${ALREADY_REDACTED_OR_LITERAL})${QUOTED_OR_BARE_SECRET_1}`,
      "gi",
    ),
    "$1=[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`(?<![A-Za-z0-9_-])(${BARE_SECRET_KEY})[ \t]*:[ \t]*(?!${ALREADY_REDACTED_OR_LITERAL})${QUOTED_OR_BARE_SECRET_4}`,
      "gi",
    ),
    "$1:[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`(?<![A-Za-z0-9_-])(${UPPER_SECRET_KEY})[ \t]*=[ \t]*(?!${ALREADY_REDACTED_OR_LITERAL})${QUOTED_OR_BARE_SECRET_1}`,
      "g",
    ),
    "$1=[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`(?<![A-Za-z0-9_-])(${UPPER_SECRET_KEY})[ \t]*:[ \t]*(?!${ALREADY_REDACTED_OR_LITERAL})${QUOTED_OR_BARE_SECRET_4}`,
      "g",
    ),
    "$1:[REDACTED]",
  ],
]);

const EMAIL_RE = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const JSON_STRING_LITERAL_SINGLE_LINE_RE = /(?:"""[\s\S]*?"""|"(?:\\.|[^"\\\r\n])*")/g;
const JSON_STRING_LITERAL_MULTILINE_SYNC_RE = /(?:"""[\s\S]*?"""|"(?:\\[\s\S]|[^"\\])*")/g;
const MAX_NESTED_JSON_DEPTH = 4;

function scrubEmails(input) {
  return input.replace(EMAIL_RE, (full) => {
    const lower = full.toLowerCase();
    if (ALLOWED_EMAILS.has(lower)) return full;
    if (ALLOWED_EMAIL_SUFFIXES.some((suf) => lower.endsWith(suf))) return full;
    return "[REDACTED_EMAIL]";
  });
}

function unescapeAndScrubJsonLiterals(input, literalRe, depth) {
  return input.replace(literalRe, (lit) => {
    if (lit.startsWith('"""') || !lit.includes("\\") || lit.length > 65_536) return lit;
    try {
      const unescaped = JSON.parse(lit);
      if (typeof unescaped !== "string" || !unescaped) return lit;
      const scrubbedInner = scrubEmails(applySecretRulesAndNestedStrings(unescaped, depth + 1));
      return scrubbedInner === unescaped ? lit : JSON.stringify(scrubbedInner);
    } catch {
      return lit;
    }
  });
}

function applySecretRulesAndNestedStrings(input, depth = 0) {
  let out = input;
  if (depth < MAX_NESTED_JSON_DEPTH && out.includes("\\")) {
    out = unescapeAndScrubJsonLiterals(out, JSON_STRING_LITERAL_SINGLE_LINE_RE, depth);
    if (out.includes("\\")) {
      out = unescapeAndScrubJsonLiterals(out, JSON_STRING_LITERAL_MULTILINE_SYNC_RE, depth);
    }
  }
  for (const [pattern, replacement] of SECRET_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactThreadText(raw, { maxChars = 1200 } = {}) {
  if (raw === null || raw === undefined) return "";
  let out = String(raw).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  out = applySecretRulesAndNestedStrings(out, 0);
  out = scrubEmails(out);
  out = out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (Number.isInteger(maxChars) && maxChars > 0 && out.length > maxChars) {
    const cleanBeforeSlice = !containsUnredactedSecret(out);
    let cut = maxChars;
    let candidate = `${out.slice(0, cut)}…[truncated]`;
    while (cleanBeforeSlice && cut > 0 && containsUnredactedSecret(candidate)) {
      const prevSep = Math.max(
        out.lastIndexOf("\n", cut - 1),
        out.lastIndexOf(",", cut - 1),
        out.lastIndexOf(" ", cut - 1),
      );
      cut = prevSep > 0 ? prevSep : 0;
      candidate = cut > 0 ? `${out.slice(0, cut)}…[truncated]` : "";
    }
    out = candidate;
  }
  return out;
}

export function unredactedSecretRule(raw, depth = 0) {
  const s = String(raw ?? "");
  for (const [pattern, , family] of SECRET_RULES) {
    pattern.lastIndex = 0;
    if (pattern.test(s)) return family;
  }
  if (depth < MAX_NESTED_JSON_DEPTH && s.includes("\\")) {
    for (const literalRe of [JSON_STRING_LITERAL_SINGLE_LINE_RE, JSON_STRING_LITERAL_MULTILINE_SYNC_RE]) {
      for (const m of s.matchAll(literalRe)) {
        const lit = m[0];
        if (lit.startsWith('"""') || !lit.includes("\\") || lit.length > 65_536) continue;
        let unescaped;
        try { unescaped = JSON.parse(lit); }
        catch (error) {
          // Malformed escaped fragments are covered by the direct escaped-key rules in SECRET_RULES.
          if (error instanceof SyntaxError) continue;
          throw error;
        }
        if (typeof unescaped === "string" && unescaped !== s) {
          const family = unredactedSecretRule(unescaped, depth + 1);
          if (family !== null) return family;
        }
      }
    }
  }
  return null;
}

export function containsUnredactedSecret(raw, depth = 0) {
  return unredactedSecretRule(raw, depth) !== null;
}
