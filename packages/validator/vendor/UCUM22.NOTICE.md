# UCUM 2.2 syntax backend

This generated, isolated syntax backend derives from UCUM-LHC 7.1.10 and the
unmodified official UCUM 2.2 essence (ucum-org/ucum commit
d060c6d3dfe3b0deb196c190b8024d95385e0b92). The NLM 2.1 essence supplies a
dependency-compatible import order only; its unit values and extra atoms do
not replace the official 2.2 definitions.

The Records build enforces metric-only prefixes, uses prototype-free lookup
dictionaries and removes upstream console diagnostics. It exports unit-string
validation only. It does not expose or attest numeric unit conversions.
No installed upstream package is modified. Source receipts, generated artifact
checksums and compiler identity are recorded in ucum22.manifest.json.

UCUM is a standard of the Regenstrief Institute and the UCUM Organization.
This implementation is independent and is not endorsed by those organizations.
UCUM specification and license: https://ucum.org/ucum and https://ucum.org/license.

## UCUM-LHC and UCUM notices

# LICENSE

Licensing and Copyright Notice and Terms of Use

Owner Notice: This software (including any associated website-service or 
downloadable source (code) was developed by the Lister Hill National Center 
for Biomedical Communications (LHNCBC), a research and development division 
of the U.S. National Library of Medicine (NLM), with the permission and based 
on the copyrighted content of the Regenstrief Institute.

This material may contain content from LOINC &#174; (http://loinc.org). The 
LOINC table, LOINC codes, LOINC panels and forms file, LOINC linguistic variants 
file, LOINC/RSNA Radiology Playbook, and LOINC/IEEE Medical Device Code Mapping 
Table are copyright &#169; 1995-2016, Regenstrief Institute, Inc. and the 
Logical Observation Identifiers Names and Codes (LOINC) Committee and is 
available at no cost under the license at http://loinc.org/terms-of-use. 
LOINC &#174; is a registered United States trademark of Regenstrief Institute, Inc. 

If LOINC content is included, this software is distributed under the conditions 
set forth at https://loinc.org/terms-of-use and the following terms and conditions.

If this product includes all or a portion of the UCUM table, UCUM codes, and 
UCUM definitions or is derived from it, it is subject to a license from 
Regenstrief Institute, Inc. and The UCUM Organization. Your use of the UCUM table, 
UCUM codes, UCUM definitions also is subject to this license, a copy of which is 
available at https://ucum.org/license. The current complete UCUM table and UCUM 
Specification are available for download at https://ucum.org. The UCUM 
table and UCUM codes are copyright &#169; 1995-2009, Regenstrief Institute, Inc. 
and the Unified Codes for Units of Measures (UCUM) Organization. All rights reserved. 

If UCUM content is included, this software is distributed under the conditions 
set forth at https://ucum.org/license and the following terms and conditions.

The following terms and conditions are based on the BSD open-source license.

If publishing research that used this software, please include a citation that 
acknowledges it. 

Redistribution and use in source and binary forms, with or without modification, 
are permitted for commercial and non-commercial purposes and products alike, 
provided that the following conditions are met:

  * Redistributions of source code shall retain the above Owner Notice, this 
  list of conditions and the following disclaimer, and display them prominently.
  * Redistributions in binary form shall prominently reproduce the above Owner 
  Notice, this list of conditions and the following disclaimer in the 
  documentation and/or other materials provided with the distribution.
  * Neither the names of the National Library of Medicine (NLM), the Lister 
  Hill National Center for Biomedical Communications (LHNCBC), the National 
  Institutes of Health (NIH), nor the names of any of the software contributors 
  may be used to endorse or promote products derived from this software without 
  specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE OWNER AND CONTRIBUTORS "AS IS" AND ANY EXPRESS 
OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF 
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT 
SHALL THE OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, 
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, 
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR 
BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER 
IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) 
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE 
POSSIBILITY OF SUCH DAMAGE.
THE UCUM TABLE (IN ALL FORMATS), UCUM DEFINITIONS, AND SPECIFICATION ARE 
PROVIDED "AS IS." ANY EXPRESS OR IMPLIED WARRANTIES ARE DISCLAIMED, INCLUDING, 
BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A 
PARTICULAR PURPOSE.



## Bundled is-integer: LICENSE

DO WHAT THE FUCK YOU WANT TO PUBLIC LICENSE
Version 2, December 2004
Copyright (C) 2004 Sam Hocevar <sam@hocevar.net>

Everyone is permitted to copy and distribute verbatim or modified copies of this license document, and changing it is allowed as long as the name is changed.

DO WHAT THE FUCK YOU WANT TO PUBLIC LICENSE
TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION

0. You just DO WHAT THE FUCK YOU WANT TO.


## Bundled is-integer: LICENSE.md

This project is licensed under the [WTFPL][] and [ISC][] licenses.

[WTFPL]: https://en.wikipedia.org/wiki/WTFPL
[ISC]: https://opensource.org/licenses/ISC

## WTFPL

DO WHAT THE FUCK YOU WANT TO PUBLIC LICENSE
Version 2, December 2004

Copyright (C) 2004 Sam Hocevar \<sam@hocevar.net>

Everyone is permitted to copy and distribute verbatim or modified copies
of this license document, and changing it is allowed as long as the name
is changed.

DO WHAT THE FUCK YOU WANT TO PUBLIC LICENSE TERMS AND CONDITIONS FOR
COPYING, DISTRIBUTION AND MODIFICATION

0. You just DO WHAT THE FUCK YOU WANT TO.

## ISC

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.


## Bundled is-finite: license

MIT License

Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
