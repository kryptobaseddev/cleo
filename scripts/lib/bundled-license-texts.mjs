/**
 * What the module graph cannot tell {@link module:./bundled-licenses} (T16790):
 * texts a package declares but does not ship, and code copied in without a mark.
 */

import { readFileSync } from 'node:fs';

/** Full text of the Apache License 2.0. */
export const APACHE_2 = readFileSync(new URL('./Apache-2.0.txt', import.meta.url), 'utf8');

/**
 * @param {string} copyright - The copyright line of the package.
 * @returns {string} The MIT licence with it.
 */
const mit = (copyright) => `The MIT License (MIT)

${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`;

const LUKE_EDWARDS = mit(
  'Copyright (c) Luke Edwards <luke.edwards05@gmail.com> (https://lukeed.com)',
);

/**
 * Packages whose npm archive has no licence file, only the declaration. The text
 * counts only while the package still declares the same licence.
 * @type {Record<string, {license: string, text: string}>}
 */
export const TEXT_NOT_SHIPPED = {
  // 3.0.23 of the same package, and @ai-sdk/provider beside it, ship this notice.
  '@ai-sdk/provider-utils': {
    license: 'Apache-2.0',
    text: `Copyright 2023 Vercel, Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.`,
  },
};

/**
 * Packages whose ready-made files hold other packages with no comment or source
 * map to tell. The build copies the files and stops when the version changes, so
 * that somebody reads them again.
 * @type {Record<string, {version: string, packages: {name: string, license: string, text: string}[]}>}
 */
export const COPIED_UNMARKED = {
  // files/handler.js and files/index.js.
  '@sveltejs/adapter-node': {
    version: '5.5.4',
    packages: [
      ...['sirv', 'totalist', 'mrmime', '@polka/url', 'polka', 'trouter', 'regexparam'].map(
        (name) => ({ name, license: 'MIT', text: LUKE_EDWARDS }),
      ),
      {
        name: 'set-cookie-parser',
        license: 'MIT',
        text: mit('Copyright (c) 2015 Nathan Friedly <nathan@nfriedly.com> (http://nfriedly.com/)'),
      },
    ],
  },
};
