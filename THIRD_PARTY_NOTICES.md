# Third-party notices

## FIX dictionaries

API Lab bundles the FIX 4.2 and FIX 4.4 dictionary data published by the
Apache-2.0 `@boarteam/fix-dict-fix42@4.1.0` and
`@boarteam/fix-dict-fix44@4.1.0` packages, pinned from
`boarteam/fix-protocol` commit
`008c7e78f91629bbda0000c3e13e10e153f46a06`.

The bundled files are located in `apps/desktop/src/data/fix/`.

- Dictionary structure for FIX 4.4 originates from the QuickFIX FIX44.xml
  data dictionary. This product includes software developed by
  quickfixengine.org.
- Dictionary structure for FIX 4.2 originates from the FIX Repository, 2010
  Edition, copyright FIX Protocol Limited.
- Field, enum, and datatype descriptions originate from the Apache-2.0 FIX
  Orchestra orchestration files, copyright FIX Protocol Limited.
- "FIX" and "Financial Information eXchange" are trademarks of FIX Protocol
  Limited. API Lab is independent and is not affiliated with or endorsed by
  FIX Protocol Limited.

The complete upstream notices are included at:

- `apps/desktop/src/data/fix/THIRD-PARTY-NOTICES-fix42.txt`
- `apps/desktop/src/data/fix/THIRD-PARTY-NOTICES-fix44.txt`
- `apps/desktop/src/data/fix/LICENSE-APACHE-2.0.txt`

## DiceBear avatars

Profile avatars are rendered locally with DiceBear 11:

- `@dicebear/core@11.2.0`, MIT License, copyright Florian Körner.
- `@dicebear/styles@11.2.0`, the style definition files. Each avatar style
  carries its own license (CC0 1.0, CC BY 4.0, MIT, or the artist's own
  "free for personal and commercial use" terms), recorded per style in
  `apps/desktop/src/utils/avatarStyleCatalog.ts` together with the creator.
  The avatar editor shows the creator and license of the selected style,
  which provides the attribution CC BY 4.0 requires.
- The avatar presets in `apps/desktop/src/assets/avatar-presets/` are copied
  from the DiceBear documentation site (`dicebear/dicebear`,
  `apps/docs/.vitepress/theme/presets/`), MIT License, copyright Florian Körner.
  The avatar editor's behaviour is modelled on the DiceBear playground in the
  same repository.

API Lab is independent and is not affiliated with or endorsed by DiceBear.
