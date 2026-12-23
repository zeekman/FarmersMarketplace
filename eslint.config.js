import i18next from 'eslint-plugin-i18next';

export default [
  {
    files: ['src/**/*.jsx'],
    plugins: {
      i18next,
    },
    rules: {
      'i18next/no-literal-string': [
        'error',
        {
          mode: 'markup',
          'jsx-attributes': {
            include: ['alt', 'aria-label', 'placeholder', 'title'],
          },
          words: {
            exclude: [
              '^[a-z0-9-]+$',
              '^[A-Z0-9_]+$',
              '^[0-9]+(px|rem|em|%|vh|vw|s|ms)?$',
              '^data-testid$',
              '^className$',
              '^id$',
              '^key$',
              '^type$',
              '^name$',
              '^role$',
              '^htmlFor$',
              '^to$',
              '^href$',
              '^src$',
              '^variant$',
              '^size$',
              '^color$',
              '^status$',
              '^testid$',
            ],
          },
        },
      ],
    },
  },
];
