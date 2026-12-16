# Third-party notices

The plugin's own code and documentation are licensed under the MIT License in
[`LICENSE`](LICENSE). This file covers the Microsoft material redistributed
with the plugin.

## Microsoft Pragmatic Rust Guidelines

- Upstream project: [microsoft/rust-guidelines](https://github.com/microsoft/rust-guidelines)
- Upstream site: [microsoft.github.io/rust-guidelines](https://microsoft.github.io/rust-guidelines/guidelines/index.html)
- Book version vendored here: 2026.6 (90 rules in 13 categories)
- Vendored source copy: `source/guidelines/`

The following material originates from that project and is redistributed under
the MIT License below:

- the guideline text and examples in `source/guidelines/` and their rendered
  form and derived text in `data/guidelines.json`;
- the book screenshots in `assets/M-*.png` and the corresponding copies under
  `source/guidelines/`.

The license text is also kept, unmodified, at `source/LICENSE.md`; the upstream
book's own copy is at `source/LICENSE`.

```text
MIT License

Copyright (c) Microsoft Corporation.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The dependency packages listed in `package.json` are not vendored in the npm
package; npm installs them under their own licenses.
