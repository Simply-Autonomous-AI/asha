```
engine: llama-cpp-deepseek41-draft
basis: diff-review
repo: ggml-org/llama.cpp
commit: b72050d03ae14bb3cb5138ecefab3f3f65157d31
baseTag: v0.7.0
baseCommit: 620d2225cc436ab0b001e3200e590e3b286ef9ab
diffSha256: 73258b307791f5533df99276ec8e9922644bf1cf9ba5960d2e5b975ee90daae6
files: 260
tools: none
licenseSha256: 94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d
verified: 2026-11-27
```

## Files

| Path | Status | sha256 |
|---|---|---|
| .devops/intel.Dockerfile | M | 1af35deff990f037162c56576a2f6c4756cdb4ea66ff2bb1c5b7c5b4fbfab0bb |
| .flake8 | M | 654839d96f811b7bc0a62c5cd6c2a6b7b4c82d0fe0f680ef91894b39000052fd |
| .github/workflows/build-and-test-snapdragon.yml | M | 317189e0c3f5340e3621392e62776944560fb9e87964a70e2a68cc5fb19fedd4 |
| .github/workflows/build-sycl.yml | M | fa123841d36096f1f1a4f5d82d845f58d266fb8089dbc3a15146f19e010e65f2 |
| .github/workflows/make-release.yml | M | f1b111fdd8c33a6a97b841eabb8b375ad9026a57c83a206aed8ab41cf0ae76d3 |
| .github/workflows/release.yml | M | 8106296b47baf187286c7c5ce57a399ee2e033088a75b9d4e0b79851ca37acce |
| .pi/gg/SYSTEM.md | M | dd83679c7f1bfe075565accb1dab881c3cbe8d090745a0938cc83066025bb4b8 |
| AGENTS.md | M | 67d92a8d2f75a85b640afcfcfb8f8f8d92c0e719f9587d9584f936860bf59c38 |
| common/chat.cpp | M | 235805e7beff57d22892fb06607f06595ebaa92b595488aa0c6dd4a5ff862d52 |
| common/chat.h | M | 7e1a0a2dd930d748cadc3eb85b6544950b432da63da6651369f453dad4d36cd1 |
| common/common.cpp | M | d10ea1ff4253a1d6aedef3e73f16c3f2297975ca17254a82fac395aa2213ebd4 |
| common/common.h | M | 4fccf4cadf65d4c1dfcfcd4e0fb6e7d5803263c2ce1e523dce9ad88d28db8caf |
| common/download.cpp | M | 08374edafb1362be46f4c5abdf65e41d11664f32d3c0c7c209480da172838304 |
| common/download.h | M | e098a236835099ce01b76d7739ff609001b1a00a652f0b18840e23b7716c11fe |
| common/http.h | M | 949e44f9c592d1f894818765d8bf433e3cfd183430696464e4965447643d2de1 |
| common/jinja/value.cpp | M | d19ea29672ff02e2178cb777647d068f3c3a694ab00998ae32c441b7710ba339 |
| common/ngram-cache.cpp | M | 4dde8f63a6336db760443fd32573efdbff5fc77e97bd7f3313177aed56c47b27 |
| common/parsers/deepseek.cpp | M | e7de1ecfeb28ae2e1866e9a8666ab0fe6904bcf254566c917824801197a90e44 |
| common/parsers/harmony-xml.cpp | A | b5934dc9e6ad09344aec8ccb8c0fe977a800494509daefc8b4e43336abc5c770 |
| common/parsers/muse-spark.cpp | A | b443c22418e299040c595b87449b3bbed92720283ae44aad14d03a1606270bd3 |
| common/parsers/parsers.h | M | 4ea1ed0be0f2a2649c218cbfb61cc12529b71aa90bd1f43d9393d5de4da35714 |
| common/parsers/sources.cmake | M | c2fab372ca14b7ed47406ff03a8cbab0d09bbcabfdd97d4a2f72587ef6df5c94 |
| conversion/__init__.py | M | e498e8d420e9d19ff4558970b5232823ead11abf1a941a1bff1a27fdb91de793 |
| conversion/base.py | M | a1a460d5f8a8426fc91b7ab406c0a92d7404938c3f4a1aad69c5a9fc3211e12c |
| conversion/beam.py | A | 7f23c8ad14cb2a718a8c7c1a964181aa589ad50e79cea7b4360c5c301301806c |
| conversion/deepseek.py | M | efaa113fa5d137e564f64bd1ae73a6280473e8b7a6e1b7544fb14c105128d23b |
| conversion/deepseek41.py | A | 08fb940fca2362975d84d0301aaea893e6394b1ae2456fca2e21f58ef52220b7 |
| conversion/granite.py | M | facfb194ae08514cc934b5988cda4e1e1e0a7c09ea5992ed0218ce967553df45 |
| conversion/kolibri1.py | A | bc8a76e24d6cd5c1b1ec762f09da4c832a4836e0863e8e67dbd8af0113d04604 |
| conversion/mellum.py | M | 74229c11266afd41e58ae71a2bf1cf1a4166560b3b48fad86abc52f4c8e2ae0b |
| conversion/mistral3.py | M | 6e434569a3cc66092ed9e5d26dca426c0cbbbcf15133d01e638fffc13e666679 |
| conversion/muse_glimmer.py | M | 06c8ae25c939010399f50491e8b33dda1f37867c16e1e862d8926cbc56134704 |
| conversion/muse_spark.py | A | 7516994b7e3d54c5f945db6bac4c102e66b8da48c863d7156e82acdae34a551d |
| conversion/pplx_decider.py | M | 3255f43abdbc4ee111e073d0eac391619bddd2b69cf01d89d5630b5b44749296 |
| conversion/ultravox.py | M | aabb7d8065727248b01d68f7d585f176f1ad03dbaa419465a3d66658067b02d2 |
| convert_hf_to_gguf.py | M | c9f5f413dcb77b1272f80b26a270ef44c82612a2af7c70712cfdd8446b0788f2 |
| convert_hf_to_gguf_update.py | M | 986c85c3d71c4c4142228c2640f4468cfb0e456477ae3e5ed0a9d441ac4d0587 |
| docs/backend/snapdragon/developer.md | M | 7e06b90dd92b5e2978db80592d58279d145f7503ee6a8f3c1d2b90625c840671 |
| examples/llama-eval/README.md | M | a0411e34a2f6de0d857ab672fdcee90d4c2268f9e1fb1f28fc8566f67a29c56a |
| examples/llama-eval/agentic_eval.py | A | 4c53904655062c04e9b71576c47fd9e40a3aa2ce092563784e39c32b5ecd1fb0 |
| examples/llama-eval/eval_sandbox.py | A | 13a1202bd2944bb1824266d797435a67521e7827778e078a1fc2b12a71d22732 |
| examples/llama-eval/llama-eval.py | M | c167accdeea5802cb37f4601509b3cc82fc0ec98d8e1f9feb2ea0afa82f6451c |
| examples/llama-eval/llama-server-simulator.py | M | 3375fe12d1181a2b7e9e110a155c819368d450ed2c94439096b968f87a2e4647 |
| examples/sycl/build.sh | M | 51985cc285ee0bdb95a285c04953751bf9c1c55ade58fcea020325ed6850afe2 |
| examples/sycl/win-build-sycl.bat | M | fcb6d392e077cae6d68519f5ca2ecbcf7eaddfefc26c980b741220579c8c101a |
| ggml/include/ggml.h | M | b2c45c771bd05086df7bf84306f2cc6ba01e1480cded9de25d58784d7c2a1a98 |
| ggml/src/ggml-common.h | M | 234523280de058a0dd6bbb63b8db72999cc21aad635205dc3051b11030eabdf4 |
| ggml/src/ggml-cpu/arch/s390/quants.c | M | d171d40223f13dac82d61a9ba8304f9f242fbbe519174d1cdc2f1199a276ade3 |
| ggml/src/ggml-cpu/arch/s390/repack.cpp | M | 9f7a310b1cf25b528b0a90f4b8dce60acef626e94b2c03b52a9d5272dcb351ec |
| ggml/src/ggml-cpu/ggml-cpu-impl.h | M | fd3e46b3e95c8aadda96f17ed13a4a2e83d122d7108c5b56951c80cc29224950 |
| ggml/src/ggml-cpu/ggml-cpu.cpp | M | af60ca4ae3bcaefc9e0ba894590f692fbdbccc1421d54a3fc1a595b8fa849f52 |
| ggml/src/ggml-cpu/ops.cpp | M | ce7fd8018f35cb96ef00cb1f7abbe6268e305910d749fc52745a49eb84d54526 |
| ggml/src/ggml-cpu/tiled/tiled-kernel.cpp | M | 1d311e25a1da81029ff3644505e1c63b5f65711ad44edb10ac20d1349f8ba5f1 |
| ggml/src/ggml-cpu/unary-ops.cpp | M | 57a73a81b91473945040054a03bd921f1f77656d217e205cf8fd7f1e0acae7ad |
| ggml/src/ggml-cuda/dequantize.cuh | M | 33eb771696677a11fa69a5a014a815a04feb5f55d987c14ec0a5ecccadd26b38 |
| ggml/src/ggml-cuda/fattn.cu | M | b286c1ac71064d43003d34d8cebfe2fa9627657d22a5ca4eb83f60d0ef0fd44e |
| ggml/src/ggml-cuda/getrows.cu | M | 1be044d8aecd043ef8198d247b0d9159e5eae1f7db36bf310cda7bba4816ded1 |
| ggml/src/ggml-cuda/ggml-cuda.cu | M | c5e742fc9eee9e38fb646c446db5b5aa07023e8a5f5a6d11a76729ab6b5dcdce |
| ggml/src/ggml-cuda/mmq-load-tiles.cuh | M | 829528f15e95ff0d665efa1e36f3458730c3b36800231b16cb7c245fc9b0b3c5 |
| ggml/src/ggml-cuda/mmvq.cu | M | 63dda3d1b8ca90959d596e8d623f60cfed7ed45c0996be995c3bc6a20611dfa3 |
| ggml/src/ggml-cuda/norm.cu | M | 6f613109716dae7e5e4dbbe56e7c442f796b7540ab07dc1eb9c43536da1c1c98 |
| ggml/src/ggml-cuda/topk-moe.cu | M | c67c4058d459ca74b4a31fb16b18531cf33bf599a616010ba76fc023125bf487 |
| ggml/src/ggml-cuda/topk-moe.cuh | M | 6fc2eb28820146520e8c3ce5d51ce42362a5fef1bb0a4b22151842f21670ee1f |
| ggml/src/ggml-cuda/unary.cu | M | 795aa9fba7ce9f89aed2c39fd1832c364245096d28c7ec81b623b38794a077b9 |
| ggml/src/ggml-cuda/vecdotq.cuh | M | 37aa1bbf64367736a65a122ccc49ce2ce8a305eeb4931385156d282c1efbf296 |
| ggml/src/ggml-hexagon/CMakeLists.txt | M | 938a5272e666f93dc73ce89e5fc09e716c4ba621de0771d40cb4cc9c0e0af488 |
| ggml/src/ggml-hexagon/ggml-hexagon.cpp | M | 92d89a579bbe73fd563f7d78950ddf8237d707433454fbe50c7d62b551a4d208 |
| ggml/src/ggml-hexagon/htp-opnode.h | M | 348a4e5498ddb272afa0033c442796d3d0583d502b1869c1302c63025312dd92 |
| ggml/src/ggml-hexagon/htp-repack.cpp | A | 06d87eb8650c2547e8e6d112c7694942a414f40160262bd5200283b5b37d9f74 |
| ggml/src/ggml-hexagon/htp-repack.h | A | a68fabaa9e8f1f9cae0a8f1a9a0f239ff4a123c97756590497f038df6697a53b |
| ggml/src/ggml-hexagon/htp/CMakeLists.txt | M | 598994509ba9e3ac4ebc9a9bc2f2cfa26f6f004e3c3a89384d15fec77580a900 |
| ggml/src/ggml-hexagon/htp/flash-attn-ops.c | M | 0ed1f7b95412277a24e1e526dd82998a2ea0aa57fa7350e6e1afeaaa85ea7150 |
| ggml/src/ggml-hexagon/htp/get-rows-ops.c | M | cf211f12dc63d72325ac7bafc8c4be8941e5e6ef36c813b4bfbde7d826e67973 |
| ggml/src/ggml-hexagon/htp/get-rows-ops.h | M | 7a93b2193624df260c313febe2c60d586f54a37a54be014f96751b2762bf8eac |
| ggml/src/ggml-hexagon/htp/hmx-mm-kernels-tiled.h | M | 55e39f66cff4bde164e3ed3f8038aaea9f4b56d83c58546cfd8558111a5beb53 |
| ggml/src/ggml-hexagon/htp/htp-ctx.h | M | 601c81fb1f48c1e75b9e0dda74294d01fe0934c4dc6de2dda529f9f93c736d35 |
| ggml/src/ggml-hexagon/htp/htp-dcache.c | R | 9e42c26cf08007e9e240376e791d4cfe967d8724b3323e88206fbf21b801a235 |
| ggml/src/ggml-hexagon/htp/htp-dcache.h | A | 0dbd02f7294b8f48f3ec62fc88a5dbebd4ca10b957c444c8fcff8319f9262817 |
| ggml/src/ggml-hexagon/htp/htp-ops.h | M | e2c10d3beccee70f79e1b35eac8ebb43c9b59263b18f3cb05976c7c148da4ea1 |
| ggml/src/ggml-hexagon/htp/htp-tensor.h | M | 50d5d40f1fae236b205307551717238f4858c25e8316e97be706eb2a494f2ef6 |
| ggml/src/ggml-hexagon/htp/hvx-mm-kernels-float.h | M | 29911901849ebdcf218106f8256d9ccfc26988cb0484c0a81363462cdaa74034 |
| ggml/src/ggml-hexagon/htp/hvx-mm-kernels-tiled.h | M | e8da2e87deaedcdefa0bb89c42be90ccda37bb2d024cda19056bedd2f23f37c0 |
| ggml/src/ggml-hexagon/htp/hvx-quant.h | M | cc113d96af678d017b257fdd1694c9187b0a6a3d9c9a8465e7c3f5682bf045d2 |
| ggml/src/ggml-hexagon/htp/main.c | M | 3d9c957ba4562e67dee54fca4ebc600959bdf4a66da4ffec312d31fb484d3969 |
| ggml/src/ggml-hexagon/htp/matmul-ops.c | M | eb176002e06e31d9c2b025a4f86385356ff07d9a6fc9ab2afe913bf6299659f0 |
| ggml/src/ggml-hexagon/htp/matmul-ops.h | M | 80cd94fdacbfdafb190a671f7d25fcb9813823dcc8d26fda756c93ceb6f0105e |
| ggml/src/ggml-hexagon/htp/unary-ops.c | M | 29deee9aab262f7f823799a391099b70a0a2fb280173f049d485c007cad7745c |
| ggml/src/ggml-impl.h | M | 7bb6f965854445fc53206300931e5b45bbea8e878f2858a858995720f300fd31 |
| ggml/src/ggml-opencl/CMakeLists.txt | M | 9a145eabe5dfd4c0bb552f8f23f520f28a6789f59b177c770717c70f598c2c3c |
| ggml/src/ggml-opencl/ggml-opencl.cpp | M | 653c95e1b5eb1c9012415011fe42cecaebc64bfa90af925a6d9c9c11a63d7034 |
| ggml/src/ggml-opencl/kernels/transpose_activation_q8.cl | A | 20960807162535da32e5b90e016fdb2584f9708aa3360cdacb1d4bdef51c9181 |
| ggml/src/ggml-quants.c | M | 88de76f949aff3fbaa2a9b351ff4b8d2d7bd5a32cc2f9e23984201f80050a04f |
| ggml/src/ggml-quants.h | M | bfafbb1afd30ed26c4796c528e5a3497e3c13e063dbddce59ffba7bf4d4e21cb |
| ggml/src/ggml-sycl/common.cpp | M | c5cb96b282b434de86f4ff651b5bf89dc3f9b48b252559fdc6ea5b3d1254d49e |
| ggml/src/ggml-sycl/convert.cpp | M | 54031b0ba8fadd1b1d763a2e64d83af270dcf720fcd5086aee99229306f23b57 |
| ggml/src/ggml-sycl/cpy.cpp | M | 09e6e2b3bc9d0d384d744cdccf75ea7a614608f2fa6a68aef80d0a06365e01a0 |
| ggml/src/ggml-sycl/dequantize.hpp | M | 1f546d5d6dc96582bb75de58b20ec5ca893634e51e7338e4e9b5ab6969237782 |
| ggml/src/ggml-sycl/ggml-sycl.cpp | M | 6cf243dc85fcd308a298ac81d2aacf04fe6af1d564803a68eedaa8d6df952f7c |
| ggml/src/ggml-sycl/mmvq.cpp | M | 667f785de14c1a67d441d0a030e4596dc50cd0c85ba84149f6db8235045feb37 |
| ggml/src/ggml-sycl/roll.cpp | M | de0ece4214ad1c73404ea9771f1edffdc08e6d0934464269a6ec3fea0a38408d |
| ggml/src/ggml-sycl/vecdotq.hpp | M | 4d892b0f2a775ecc160d17d5626fbdb22b1c659b6bdc4267b3393d473534dd3e |
| ggml/src/ggml-vulkan/ggml-vulkan-buffers.cpp | M | 26a0e6f5d54c984f96b15da69926add8e5fef60b91812d558d279fe075660890 |
| ggml/src/ggml-vulkan/ggml-vulkan-types.h | M | 046e3dc29a1cd62ab0857f5aa7cc726ac4bce7c4d6e2bd03a0557a919884073a |
| ggml/src/ggml-vulkan/ggml-vulkan.cpp | M | 6c06ac0365175b6931d32337fdd873d35672e0028e7b0b406ba6087b0723298b |
| ggml/src/ggml.c | M | 76086dbe1d8fddb613cd4e0ad248686debd96084ce1492d638278366c5b07e50 |
| gguf-py/gguf/constants.py | M | 20937c2fe0ebbe8834debaf5a5c7f41dcffb102a92128e3fd0bb6f41211299ef |
| gguf-py/gguf/gguf_writer.py | M | 58b77a51f826fb23f40b0cda1e25c038f8ae8a05642705861b1b69f1a53ba7d3 |
| gguf-py/gguf/quants.py | M | 83d7d84973c5a4a14962f23496f3a123b8b7f60687d7b1a6284f3d7cb5eee411 |
| gguf-py/gguf/scripts/gguf_convert_endian.py | M | bd7653fca5115403160263215faa714b805bd2313e94e4ae782179b210dfca34 |
| gguf-py/gguf/tensor_mapping.py | M | 318f79d59372b16dbf181d485432f6b57e04580bf3b03767cfdace7781d64330 |
| gguf-py/tests/test_quants.py | M | 9f69a56e0170b90897e6c930d25eefd904b3324d9397acd824f095c97912d9a9 |
| models/templates/muse-spark.jinja | A | cb4bba2a98f56cbd925a93999f245b639d7c4912b087ee360233ec5e8211ef23 |
| scripts/check-release-apiabi.sh | M | 6551d2b2fe79598ba2ea4f4ad70b194ef0c550649a4185019ee13c2a521ef73e |
| scripts/snapdragon/run.py | M | a0813598b49727e13bbf9058af5f3cbecf9978dbfe9f6afbdcf47fa26edbf5d9 |
| skills/slice-model/SKILL.md | A | 8e7307f667ea4aa134b137a2076028222737fa9090992eeeda9982b34e82143f |
| skills/slice-model/slice_model.py | A | a98e3615e51967a29d3c36e4de78fb089a47a05318c82f32baecb04bf3034dca |
| src/llama-arch.cpp | M | 6a35233894321f76f9f8f16f0372083db917abb53313728eaa859f709b2b3604 |
| src/llama-arch.h | M | 339e293515dcc5b7185773a026e0c4223eccfc886a5b37b266bd475b69cafdb7 |
| src/llama-context.cpp | M | fc6eb822fb22fd791269d01d2a97493a47656dd453b61d2508027863e7e604cf |
| src/llama-ext.h | M | 0013af204a3cab5213812dde1cbb98b34f7f02c5c9f8da6c1349a4d2a61c7655 |
| src/llama-graph.cpp | M | 223e066cae513dbd6e564b9b2b334119e405fabe1c30ac2a05fe45e604f4837d |
| src/llama-graph.h | M | 18715e219850c13c652edb2f6c64763b86061786f2422ccd286cd4c413b3669f |
| src/llama-hparams.h | M | 460dd4598ef2cf0302dfc6a539d94fb77f163f193eaa2d7374c76aff40077385 |
| src/llama-kv-cache-dsv4.cpp | M | 7b1eaafbf4bb0c51562257334a5012e3a67bac1189903ead2a2e29140de32477 |
| src/llama-kv-cache-dsv4.h | M | 9fcb41931e29c37e2804a7a6fdd15dccc08dfea6d4c17e3404c616cd58ad5a9a |
| src/llama-kv-cache.cpp | M | ce474604751880af3f8021b187ef998a1427eab4063d2b53009b4c146f09dc12 |
| src/llama-kv-cache.h | M | 1568630df98f4fda68cdf5f29e7e913704ac652b3aeceefb46658c9c8dcd63bd |
| src/llama-model-loader.cpp | M | 8bb385e16654e7091c73bbdab219b4b10e4e954fdc30c649a5085966d7a7b47b |
| src/llama-model-saver.cpp | M | a4ff1934b14326de69eb324e08764c438babc091408146cbe27e26552025cc59 |
| src/llama-model.cpp | M | 27198690a2121bb0f61641a24516c38ec8b0319a68187a16a6747e9be95a5658 |
| src/llama-model.h | M | de960929077062ee4ea45d825a94a641427cc952534b1d170aa085bdcca17fea |
| src/llama-quant.cpp | M | 5ad961211ea685b6c2ba5dd4f15b20be0b4250b451357514fd34da92d002cf9e |
| src/llama-vocab.cpp | M | 931db2c343d4e806d35301161b9ba0b2b532b1a3d13c72582882b0d0adc95149 |
| src/models/beam.cpp | A | 2d0635220eafdee80171902ec890b8494ecb2dbf5e663648de061f1d590c7c26 |
| src/models/deepseek4.cpp | M | bc1b74db5691e264bd16b62519f41c84013581473d93187ce89035df929ba840 |
| src/models/deepseek41.cpp | A | 0d47efb8596ddf14319d02e46ee4aa7e480dada7597b2217f1288c9ce1d2b8d9 |
| src/models/dflash.cpp | M | 060adb9a989bae629aca96fc293eb5b9a9223ac657eb604da4411c04d2f2d4b7 |
| src/models/glm5-next.cpp | M | 77d3b7c30c4f65a72371d6efe392ab1910bd52c85cebfa761a260e2effd9e515 |
| src/models/kolibri1.cpp | A | 6d2f5ad97687bb3b1f83ac9eb651852afaf7d9f1f8b2d853c6af08306d904cbe |
| src/models/mellum.cpp | M | c9caf37e23d33bba8a579697097f518334d8df0ccd98ba113fa287f42ba0ad02 |
| src/models/mistral3.cpp | M | 9bd6587f130cb55b34be3aa930341033889e85b01bc2b2d1b3fffea1de27a719 |
| src/models/models.h | M | 366dc207c6a96c5d3a2cfa0573945b04a838dcd74826ccaad8e5b263807c516e |
| src/models/muse-spark.cpp | A | e1019a52a82c9c710b9bf80577c63804a108389c13253b9e6a8ec7406507c708 |
| src/models/qwen4exp.cpp | M | c0d049bd189fac5c829aad0f8ff77ee3a20af7aa0c4f75d1467fc56b6b0729e6 |
| tests/fusion/MTL.csv | M | 020aabfb51883f481e096cecfb96576804e5cdd682cddcba0b9e9816071542f3 |
| tests/fusion/README.md | M | d01892923284397ad70dde647f81fbf2c19cf14699dad2b4497fd99ab78c214e |
| tests/test-backend-ops.cpp | M | e598d2eaa90dd4eadda120c34e8b3cee74ab37f1e1a12e3888eb1ac9df34f88d |
| tests/test-chat.cpp | M | 266c2076fe3380a9e18eb0136a2b9ae9bfdc0a27927cafed41ab8e59392d2515 |
| tests/test-fusion.cpp | M | 8973d4bbb1a89db5dfad1a1249ad8742c2ec51ac42ef2199f40d14e825a6c92c |
| tests/test-jinja.cpp | M | 2817af120782e035b11881bc12c75a04aaefdc217943ee10c7639e71483e6407 |
| tests/test-llama-archs.cpp | M | aff689c952d0904f86546ff807a4ba7699f3aceab2a10d233730567b2710a7fe |
| tests/test-model-resolution.cpp | M | 88268b87741970dcb8976d8f5e2198fc9347066ccc653b2e81ad2a99653d26b1 |
| tests/test-mtmd-impl.cpp | M | 5e8d69695fad179d93689e4cf8b320fc2568c25cc11622348b001f5ea250eedf |
| tools/mtmd/CMakeLists.txt | M | bfbc6d34fee4d28dd0b72de0006a7c6a0d039a631042903f1d3119c653ea7119 |
| tools/mtmd/clip-impl.h | M | 3137648acdd3128aab3ce7f67fb8f0846dd1b736945df27f9c18f870799ae57b |
| tools/mtmd/clip-model.h | M | 32c0b4e18e6ad76be843c524a012c1ee0bd07ff78286b2f9bdeee7a8d119f51f |
| tools/mtmd/clip.cpp | M | 5536ea65b49119162aa1589883538f8196fc8853b41833abdf94ecfbb5322484 |
| tools/mtmd/clip.h | M | fa7eb1c2ab6c533e29496592242954868ed387a0f393af33108a4f583d7d0a1e |
| tools/mtmd/models/deepseek4v.cpp | M | 8e15ab02d31567144ca8c11b4c4728ac1b0d79af2e02f5a473e8196f1368a781 |
| tools/mtmd/models/models.h | M | cff8e84cc0115d4728506d99f60165282a689654a1fc91bc75bbe791bc975d7f |
| tools/mtmd/models/muse-spark-audio.cpp | A | 329f80fe44052c4cc6abb095a57ffe953c6917d893f5ab2270c20752cbda41e1 |
| tools/mtmd/models/voxtral-rt.cpp | A | a20898cb158f5e1b6b8ff9a113a472f6114295b37d4d917f32856d3e6c25107a |
| tools/mtmd/mtmd-audio.cpp | M | 1b071c199b1d9e18f184c0658937dd612e075aa3d8a44ab110de03578b1c192f |
| tools/mtmd/mtmd-audio.h | M | b3f306e60561a971173f3888038731b710322f3a0cc7f3aa162c7c697b0c22a9 |
| tools/mtmd/mtmd-cli.cpp | M | 72c9163dcc2e0e491c74b6b0ee15406765e6e4c1b868ea1d3e73c2a87c9369d3 |
| tools/mtmd/mtmd-image.cpp | M | 946e00adcb7bfa7dfc457bc00b7732e81a0adaa15cf2acf4237f08fd764904a1 |
| tools/mtmd/mtmd-image.h | M | 05f3ff307795f9f5ce30291e11f7a5dae16fa3c5a26bba11516036e963d42341 |
| tools/mtmd/mtmd.cpp | M | 1c471f72150a0d728b8accd697f05eb1030dc7c6996e0bf5559f1f8b3c3b1fe3 |
| tools/mtmd/mtmd.h | M | 50f94bdca162ade1eb37828a306e3a4caea741df9297e8951558ca04b314be76 |
| tools/server/README.md | M | ad0dbc023796480d96f551c5eee69cd1c48c216d964409eea1cc9054c083ca23 |
| tools/server/server-common.cpp | M | 138d7776d5d4cabe5e98502c81d102d73afa3693fb7bdc5dd6238e0cfc8caf46 |
| tools/server/server-decision.cpp | M | 77b25922ba6d685fc178784beac64ee3e84c5f9129c6c88b9d2e8f404e1b5283 |
| tools/server/server-decision.h | M | 5f4e043e4e763620a916f3ae92525cdf34059fbf8cf764af6cd9cf05db5ddb08 |
| tools/server/server-models.cpp | M | 8abf7448e450ed32aa76ac51d7e4e28f64c4e3b07d677f6edc2acef0f4e72aae |
| tools/server/server-models.h | M | 566a6eeaf5dec6fd908685ae00f4c9d050e3b5c7fb1634c888cfc5e81f8f48e6 |
| tools/server/tests/unit/test_router.py | M | e6af8424079c41ae2b14ceac5a211c7a4c9bb80d4d0ebde32030e6108b4ef0d9 |
| tools/server/tests/utils.py | M | 7c3292ba4fa9ec2a542efa9212610f0cd41850649943a1deac7149adb28c6020 |
| tools/ui/src/lib/components/app/content/MarkdownContent/MarkdownContent.svelte | M | 52a5e0382311a1d4067437a6c21b4ac1830d0459e6ede6aeee03e089adbfb27b |
| tools/ui/src/lib/components/app/content/MarkdownContent/markdown-processor.ts | M | 7fb41d18d58df936062cb5a7b6a52df4b2a67d6035fc659a8509ef2cc0d12cb8 |
| tools/ui/src/lib/components/app/content/MarkdownContent/safe-html-config.ts | A | 742bb7a12d94ecb84104235f429503de4b6fccc915411a75fd10080a41ea4183 |
| tools/ui/src/lib/components/app/dialogs/DialogManageModels.svelte | M | 68f7aa8906069400f20fe0bdb055486b31b4cf70a64227c16e099a1b54518f5f |
| tools/ui/src/lib/components/app/models/ModelDraftSidecars.svelte | M | cbf72492866ff5ca55ac89ecf0a674d0a1389f661835c069d5a0e0f24a3e5290 |
| tools/ui/src/lib/components/app/models/ModelDraftSubline.svelte | A | 7965f87e6952513e66bcd8cc26dae63b07a3a24e4fbe22d7cbdf6859ad2d5f0c |
| tools/ui/src/lib/components/app/models/ModelId.svelte | M | 8285e42b41820f026ca1358c4effff36639687f344d2b1d4890fff2075348d29 |
| tools/ui/src/lib/components/app/models/ModelsManager/ModelsManager.svelte | M | b5a466247ba3a8dfd4cb92bcae0723ea6bf557bffe50a0a76add67bda017e3b9 |
| tools/ui/src/lib/components/app/models/ModelsManager/ModelsManagerDownloadControl.svelte | M | c91c445600c147821ae82c8cdfd2c330ef585dde4dbccc0cfffb11fc8fa9736c |
| tools/ui/src/lib/components/app/models/ModelsManager/ModelsManagerModelConfiguration/ModelsManagerModelConfiguration.svelte | M | 59d01d51ad05c4791819747e57f7554d940495eb2e831c9952325cd7632ab8ed |
| tools/ui/src/lib/components/app/models/ModelsManager/ModelsManagerModelConfiguration/ModelsManagerModelConfigurationActions.svelte | M | 1706e13658dff291d7b3c285e36d2a954a3e24a1d00b234210fcf7091b696a4e |
| tools/ui/src/lib/components/app/models/ModelsManager/ModelsManagerModelConfiguration/ModelsManagerModelConfigurationHeader.svelte | M | 9e2e72bb5b04b6b2f35853df104294905894a20ae84b31be3c824dbaa36f75c7 |
| tools/ui/src/lib/components/app/models/ModelsManager/ModelsManagerModelRow.svelte | M | b5803fc215e4d44ad2481d0999c66f739a95e4da656719b053a1c55a1b035713 |
| tools/ui/src/lib/components/app/models/ModelsManager/ModelsManagerModelsTable.svelte | M | 7201f904c996de74f8cb2364fc3527a8c83e9ae629d2021e87e43663143db857 |
| tools/ui/src/lib/components/app/models/ModelsManager/row-actions.ts | M | a70f55ce3ece54e3fbfbc86f9b24eddade01e5ebd64bf890cc545ac1d5367ab9 |
| tools/ui/src/lib/components/app/models/ModelsManager/utils.ts | M | e1c15d1c9bd8f27c9312a0b06d4a8aa86708bd195c97500e40e34ed2f4a580cf |
| tools/ui/src/lib/components/app/models/ModelsSelector/ModelsSelectorDownloadItem.svelte | M | d29e64808961666127a6dfb4d3c921827dd1869734e48a8e9fe2e4a2a281bf9a |
| tools/ui/src/lib/components/app/models/ModelsSelector/ModelsSelectorList.svelte | M | ebac81415ba9bb8cc8249b39c02149734356a280b0f2f4abc9ef52ba0372d40e |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscover.svelte | A | ee1585f61ac3d6b72f3ef612739797bf697f4f0d584b690864909d632e54a3ca |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverChatTemplateDialog.svelte | A | c90ee274cae27bd4956e020bd02f9fe16eb5b7e2c58c50868bceadbfca8539c6 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetails.svelte | A | 841a3c80fef5b150ceae3ed14341411a46487c8dd46d076101307d2310967140 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsContainer.svelte | A | 91183bda04307804604ec12317381bde0946ad25b087eafdbe086abcf1f9cdea |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsDownloadOptions/ModelsDiscoverDetailsDownloadOptions.svelte | A | 87378f2e85decf5238d0997f55879467286ae150b96444aa6ef1f08e0c31eba2 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsDownloadOptions/ModelsDiscoverDetailsDownloadOptionsDownloadCommand.svelte | A | 995201eaec753a7db41a8ba43b01cdbe4e36d21a9eaacf6abf2be2f69e91f767 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsDownloadOptions/ModelsDiscoverDetailsDownloadOptionsDraftDownloadButton.svelte | A | 886c73fdc614b08e8ea72c23cdd35a8e79a855dd1584b995db4346eb0bd90eb1 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsDownloadOptions/ModelsDiscoverDetailsDownloadOptionsQuantDownloadButton.svelte | A | b2e653471d691c3e3d682cccf67b81fbc77168537bd90750511ecfd17cfedb51 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsDownloadOptions/ModelsDiscoverDetailsDownloadOptionsRow.svelte | A | 0031fa6a88e60642d65e23e43740b833f3e63db9ae19a70e5eb787f145d2c480 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsDownloadOptions/download-options.utils.ts | A | 9e89ce0269f2c1b34ea1bec39f9df351ca730796b4df67085df5310b41e38a27 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsDownloadOptions/index.ts | A | 18b1f46b5304db3cf818d7be667f40c02c68129aa552e09be78d86c2e61875c2 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsHeader.svelte | A | 90ba186b62a88233953d86552f76a87e4acd38f27370a3b136035e6d40baadd4 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsHfHubStats.svelte | A | 421156e8b27c13ab3ee407268e4b59b26a7d1d2ea106a052343b617ab71abb2a |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsMetadata.svelte | A | f4223672da777054b32587f9ea7973a08ed26b04081d768bd48df41483085b42 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsMetadataItem.svelte | A | b5c397677cce288dba2649014a4fcc6db53aef761c84aa962d07c66dc0edda52 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsReadme.svelte | A | 4fe904ef0ca557c4ac406c53c706f28e8969c57da7411094e790600369577cce |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/ModelsDiscoverDetailsSkeleton.svelte | A | c878cc35a9f5a0b16f938828b6b297a7b3c440b5f52dd0582827964645331a92 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverDetails/index.ts | A | c2b7036489170d335aa75a95774cd7f02b3a42af554e4c9e355e8b5d0dd799a6 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverList/ModelsDiscoverList.svelte | A | 04540b860426b95ac8ddb2fa16397418ca97dbc905e55e812cb63f0abf500874 |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverList/ModelsDiscoverListItem.svelte | A | aff5fdf8250b1c9500c5405ef23afb574596c73b40c56fa79f0b0d510fe4f30e |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverList/ModelsDiscoverListItemSkeleton.svelte | A | 39d0d5d6c10ca3ec632920a7ed3d16268d5eaec492aaa1287499c9316d4fc5bb |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverList/ModelsDiscoverListSearch.svelte | A | cb244839c413a8c358b00799c553cb2f05def1433730694c698c5e24543a706e |
| tools/ui/src/lib/components/app/models/discover/ModelsDiscoverList/index.ts | A | feb9f43de20e492922cdb1f83a72026ccffe65096d34a6769533395c81a53732 |
| tools/ui/src/lib/components/app/models/discover/index.ts | A | 6ec1caf2b2c53c15bc912ee8c36e3ab3286a2177f6666b0a0d07bb7559c65725 |
| tools/ui/src/lib/components/app/models/index.ts | M | 732eeabdb1f0a5885326c93153c494cbd7126cd47fef267597ba1b181f17a962 |
| tools/ui/src/lib/components/app/settings/SettingsChat/SettingsChat.svelte | M | c02c41824f0e4453530b0736063047f3eac2c16d3f04e6cdf0b31aebd8e3cfa8 |
| tools/ui/src/lib/components/app/settings/SettingsChat/SettingsChatFields.svelte | M | 61a79e5e79cccd1fad5118beabacedcab4743ce2b5811782211841deefa51d69 |
| tools/ui/src/lib/components/ui/select/select-content.svelte | M | 593e156333d4af162af0ebef26d0b4226cf7528c6e96234e8b6000a26abd95a3 |
| tools/ui/src/lib/components/ui/select/select-trigger.svelte | M | 2a309159c1ee7c15cbeea3cab25b82faba569b5b077355fcd2468fdd64cf4af8 |
| tools/ui/src/lib/constants/huggingface.constants.ts | M | 0fb4f496b5a4a435e9010eb2b64bdbf88adf720380db8b5d4df46cf11cd78457 |
| tools/ui/src/lib/constants/icons.constants.ts | M | 88905704f129fc3eae01ca96bcfdb58a02b5eac88476c356bdd8be40ae52ba5b |
| tools/ui/src/lib/constants/index.ts | M | a121b282269a9ba8cc6b18adbbec1a1866011f5a10020f50d36c0ae30adf156b |
| tools/ui/src/lib/constants/models-discover-download.constants.ts | A | cf063beb3559bfc859e119f41f5688cd78bb0b98a185554d1e8efa21022a0e09 |
| tools/ui/src/lib/constants/models-discover.constants.ts | M | b0b892390d2f7a854a961e3ded1bbbe8ad33ae13a267634df449b40bac50c26e |
| tools/ui/src/lib/constants/settings-keys.constants.ts | M | c813defaf0154e3af8679fdbbbe7e04ff100e5fba692680d4ffe7cfddc1819fb |
| tools/ui/src/lib/constants/settings.constants.ts | M | 3e46c97894ff7847fc6633e9fe9bc194eea2bd133b17aa5baf682bbad9322c7e |
| tools/ui/src/lib/constants/storage.constants.ts | M | e82f69262830dcfff4523710266666a24aedb8629f668b3e9485cb6b34e510aa |
| tools/ui/src/lib/constants/ui.constants.ts | M | e032f2870c2d8a53cd101f300b10efb6a4f659d7667d8b8fe85c5d1875ab065b |
| tools/ui/src/lib/enums/index.ts | M | 47b8744f1f894f8ef77173407268715b956bfd536533b3fe03c1716b256f33df |
| tools/ui/src/lib/enums/model.enums.ts | M | 70a2eb7f31b0c31be98b7b734e687fd44963c2fa6900db37d9c232beb194baa9 |
| tools/ui/src/lib/enums/server.enums.ts | M | 33f31314f9ac799922a748d5710444a1c6abe4b3c57cd57224be27b3d773c441 |
| tools/ui/src/lib/enums/ui.enums.ts | M | 72dfcf84741e51b14af7c24ab26c69b767798491948fcdc4ca7401a608361be8 |
| tools/ui/src/lib/services/huggingface.service.ts | M | 223f34b4ca0c9c7037952fc7ca58b69bfee7d92ebdcb90cb29c6d3093b436e18 |
| tools/ui/src/lib/services/models.service.ts | M | b4fff6501feb296e7bde490bfd0aef4810e5f578a95f26399935b19c9c816a7f |
| tools/ui/src/lib/stores/index.ts | M | effcd6abc02ee4dedc7e248350389adb85147cdce767dd6e112b1c06baa34c81 |
| tools/ui/src/lib/stores/models-discover/index.svelte.ts | A | 860f4bbb816f27fb95544be616b3002414726b64740b369383fb2e823b2715b7 |
| tools/ui/src/lib/stores/models/index.svelte.ts | M | acbf73f2d8c540a7900767a2bce68948077223e1651c4a0c20a28137ade17b39 |
| tools/ui/src/lib/stores/models/status.svelte.ts | M | af97afbcb953f33e36d9d55a7ecfb8a6d67004a878575c2e67092ee40e02eb02 |
| tools/ui/src/lib/stores/settings/index.svelte.ts | M | fc8fd768378547d4385b014990cd73446b0faf3e16635d28dded3979df8689e3 |
| tools/ui/src/lib/stores/ui.svelte.ts | M | e1c9c89c79474787c29cc86f476b023ef6c5355b6162274597d3cf0514f0241a |
| tools/ui/src/lib/types/api.d.ts | M | 6fa2ed14c68628e2b3fb14950d55882644c97ebe10d4af0a09314ae89e94d097 |
| tools/ui/src/lib/types/huggingface.d.ts | M | 8437eef9450fd4cbe310a0f7291aa722024285c7243574f7168bb8445bf943c8 |
| tools/ui/src/lib/types/index.ts | M | 2799cad0f0472bdca98cc4fdfce52cf8e36096793518a7892a65614d2f2f53fa |
| tools/ui/src/lib/types/models-discover.d.ts | A | 4c842500a5b9c4ef2272b31966450e5b3931e361b01280c11e300c271dc8ea3c |
| tools/ui/src/lib/types/models.d.ts | M | fa9feac3ce8bee35070995ee953f92f2f07ba5482da3c37a0979accf3ece6e2c |
| tools/ui/src/lib/utils/index.ts | M | e9db321a60b9c878779d178f113c0658d61b8282194b0cbc619b9007c80af0ad |
| tools/ui/src/lib/utils/sidecars.ts | M | 629e1d3423d5c12d23900cefa54769cc12d380d35366a262666d64262101799f |
| tools/ui/tests/client/markdown-content-sanitize.svelte.test.ts | A | f9ab9e5ef778d73b81e31ca093ab6321c8d0b3e0244989b5eeba7c910e111009 |
| tools/ui/tests/client/models-download-flows.svelte.test.ts | A | 13cbcbfe6006e4e5bb7eb922a20196a4b4c0eb7021776214cefd0991212b01d4 |
| tools/ui/tests/client/models-manager-utils.svelte.test.ts | M | ed3a515dcdff93ffb3fd20a7eeda5b0287204cc0b9f9957b6596de0d621f4cec |
| tools/ui/tests/client/models-sidecar-badges.svelte.test.ts | A | 7ef7deb401782ede0ad24d189934810b51c364532a01998f48a85fb7e3a8dc07 |
| tools/ui/tests/unit/hf-helpers.test.ts | M | 830c3bc2aca48c95d5d1def86e5b3bc705ff17d9251b6965d0529ffe456c250e |
| tools/ui/tests/unit/model-id-parser.test.ts | M | ac0f5b3f055935d6a1dc8ef30534f47e49da0b0f79711a7f5dc0e88b82d0b379 |
| tools/ui/tests/unit/model-sidecar-grammar.test.ts | M | 034bf8eae3cd724046f98175f2cb770ee46c5fb9304556aabd05816d8088f119 |
| ty.toml | M | ea65d359366c7866762a6114bc01a27e6e2cda44945868d411ef92d98cabfe53 |

## Identity

- **Repository:** `ggml-org/llama.cpp`. **Commit:** `b72050d03ae14bb3cb5138ecefab3f3f65157d31`, the head of pull request #30817, "model : add DeepSeek-V4.1-Flash (deepseek41)", authored and committed by Daniel Han <danielhanchen@gmail.com>, 2026-10-19; its one parent is `797de63b2fa7396dcc8caca76834c699ac84e1c3`.
- **Base release:** `v0.7.0` (tag object `757cad021b357f417065ddbc41a6e8f87c1f8136`), which peels to `620d2225cc436ab0b001e3200e590e3b286ef9ab`; `git merge-base --is-ancestor` confirms it is an ancestor of the commit. The parent `797de63b` is on upstream's `master` (checked in the second clone's `refs/remotes/up/master`, `8e23278c`); the commit itself is not. Between base and commit are 48 commits, no merges, by 39 distinct authors: 47 upstream commits merged through GitHub (committer `GitHub`, 2026-10-15 to 2026-10-17, from "pi : expand AI disclosure with hardware and stats (#30615)" to "hexagon: add support for Q1_0 and Q2_0 (#30122)"), then the pull request's own commit. The clone also carries a build tag `b11716` on the parent `797de63b`; whether such a tag is a release is the release-list check of R5 that `verify.mts` made when it chose `v0.7.0`, not repeated here, and a diff from the older base reviews a superset of the code.
- **Diff:** `git diff --binary 620d2225… b72050d0…`, saved as `d3.patch`, 36,999 lines, about 1.7 MB; `shasum -a 256` gives `73258b307791f5533df99276ec8e9922644bf1cf9ba5960d2e5b975ee90daae6`, the header's `diffSha256`. It touches 260 files (53 added, 206 modified, 1 renamed: `ggml/src/ggml-hexagon/htp/htp-tensor.c` to `htp-dcache.c`, 97% similar), with 22,036 lines inserted and 5,069 deleted; 82 of the files (4,620 insertions) are under `tools/ui/`.

## Network

Read: `common/http.h`, `common/download.cpp`, `common/download.h`, `tools/server/server-models.cpp`, `tools/server/server.cpp` (unchanged), `tools/ui/src/lib/services/huggingface.service.ts`, `skills/slice-model/slice_model.py`, `examples/llama-eval/*`, and a search of every added line of the C and C++ the Metal build compiles for sockets, HTTP clients, `httplib`, URLs and `exec`/`popen`.

- **No new socket, listener, telemetry or URL in code the server runs for asha.** No file under `ggml/src/ggml-metal/` changed, and no new code in `src/`, `ggml/src/ggml.c`, `ggml/src/ggml-cpu/` or `common/` opens a connection.
- **`common/http.h:241-265`** (upstream #21752): `common_http_client` now reads `HTTPS_PROXY`/`https_proxy`, `HTTP_PROXY`/`http_proxy` and `NO_PROXY`/`no_proxy` and routes through the proxy they name; loopback hosts are always direct (`common_http_is_loopback`, lines 105-158). Its only callers in what `llama-server` links are the downloaders `common/download.cpp:271,420` and `common/hf-cache.cpp:177`, reached by `-hf`, `-dr`/docker or the router; asha starts the server with `--model <path> --offline`, so none is reached, and asha's environment (R11) sets none of these variables.
- **`common/download.cpp`** (resume of partial files, the sidecar table at lines 617-623, `common_download_remove_sidecars`) and **`tools/server/server-models.cpp:2537-2570`** (`POST /models` validates a Hugging Face repo by fetching its plan) are download paths of `-hf` and of router mode. Router mode is selected only when no model path, HF repo or docker repo is given (`tools/server/server.cpp:151-153`, unchanged); asha always passes `--model`.
- **`tools/ui/`** gains a Hugging Face Hub "discover and download" view (#29584) that the browser would call; the UI is not built (`LLAMA_BUILD_UI=OFF`, `LLAMA_USE_PREBUILT_UI=OFF`) and not served (`--no-ui`).
- **The build:** no change fetches anything (heading 5).
- Code asha never runs that does use the network: `skills/slice-model/slice_model.py` (HTTP range requests to Hugging Face), `examples/llama-eval/` (datasets on Hugging Face, an HTTP client to a server, a sandbox that runs `npm install`), CI workflows and `.devops/intel.Dockerfile` (heading 8).

## Files and processes

Read: the added lines of every C/C++ file the Metal build compiles, searched for `getenv`, `fopen`, streams, `std::filesystem` writes and removals, `remove`/`rename`, `system`, `popen`, `fork`, `exec`, `dlopen`; then each hit in context.

- **New environment reads in code the server runs**, each a switch whose unset value is the default: `LLAMA_DSV41_SPARSE` and `LLAMA_DSV41_HOST_GATHER` (`src/models/deepseek41.cpp:20-23`, read at 774 and 784; unset means on), `LLAMA_DSV41_KV_MIRROR` (`src/llama-kv-cache-dsv4.cpp:21-25`; unset means on), and the proxy variables of `common/http.h:241-254` (heading 2). asha's server environment is exactly `PATH`, `HOME` and `TMPDIR` (R11), so each takes its default. `GGML_HEXAGON_RT_REPACK` (`ggml/src/ggml-hexagon/ggml-hexagon.cpp`) is in a backend the Metal build does not compile.
- **No new process.** `llm_graph_host_get_rows` (`src/llama-graph.cpp:82-118`) starts up to eight `std::thread`s inside the process to gather rows; nothing in the server's code starts a program.
- **No new write outside the paths the server is given, in single-model mode.** The new writes are all in the downloader and the router: `common/download.cpp` keeps a `<file>.downloadInProgress` partial and its `.etag` in the Hugging Face cache and deletes them on a 416 or 200 answer to a resume (lines 192-198, 347-356, 399); `tools/server/server-models.cpp` writes `<cache>/unfinished-downloads.json` (line 765, via `fs_write_atomic`) and deletes the partial paths it lists (`delete_partials`, line 821). The router also sets `LLAMA_ARG_MMPROJ_AUTO` and `LLAMA_ARG_SPEC_TYPE` in its download child's environment. None runs for a server started with `--model --offline`. Noted, not counted: `delete_partials` removes whatever paths `unfinished-downloads.json` names, without confining them to the cache, so a process that can write that file can have the router delete a file of the user's; it is router mode only.

## The server's surface

Read: the whole diff of `tools/server/` and of `common/chat.cpp`, `common/chat.h`, `common/parsers/*`, `common/jinja/value.cpp`.

- **Changed under `tools/server/`:** `server-common.cpp:164-165` and `server-decision.{cpp,h}` (the Granite Switch decision type joins the existing decision handling: output modalities, label codes, prompt sharing); `server-models.{cpp,h}` (router mode: a record of unfinished downloads, `DELETE /models?sidecar=…`, a `sidecars` field on `POST /models`, `incomplete` entries in `GET /models`); `README.md` (documentation of those and of the proxy variables); `tests/` (heading 8). **`server.cpp`, `server-http.cpp`, `server-context.cpp` and every other file are unchanged**: no change to the listen address, to the API-key check, to which routes are open without a key, or to the routes a single-model server registers. The router's routes are registered only when `is_router_server` (`server.cpp:216-260`), which asha never is.
- **Request parsing:** `common_chat_msgs_parse_oaicompat` (`common/chat.cpp:431-465`) now keeps every message key other than the six it knows, and the extra keys of each tool call, as `extra_json`; `render_message_to_json_deepseek_v4_1` (lines 556-596) writes them back into the messages a DeepSeek V4.1 template renders, used only when the template holds `｜DSML｜ calls>` (line 1397). The values are JSON the client sent, passed to the sandboxed Jinja engine; the existing validation of `role`, `content` and `tool_calls` (lines 356-415) still runs first, and an exception is caught and answered as an error. One collision is a finding (L2). `common/parsers/deepseek.cpp` adds the V4.1 tag spelling, tools declared on a system message (lines 87-100), and the `reasoning_effort` mapping (lines 111-131); `harmony-xml.cpp` and `muse-spark.cpp` are new parsers chosen only by their own templates; `common/jinja/value.cpp:1302-1310` adds a `list` builtin over an object's keys. These are output and template parsers built from PEG combinators; none indexes a buffer by a value from the request.

## The build

Read: every CMake file and build script in the diff, and the tree's `CMakeLists.txt`, `ggml/CMakeLists.txt`, `ggml/src/CMakeLists.txt`, `vendor/cpp-httplib/CMakeLists.txt`, `common/CMakeLists.txt` and `tools/ui/CMakeLists.txt` at the commit.

- **Changed CMake:** `common/parsers/sources.cmake` (two sources, `harmony-xml.cpp`, `muse-spark.cpp`), `tools/mtmd/CMakeLists.txt` (two sources, `models/muse-spark-audio.cpp`, `models/voxtral-rt.cpp`), `ggml/src/ggml-hexagon/CMakeLists.txt` and `htp/CMakeLists.txt` (sources, Hexagon only), `ggml/src/ggml-opencl/CMakeLists.txt` (one kernel name, OpenCL only). None fetches, runs a program, adds a submodule (the tree has no gitlink; `.gitmodules` and `vendor/` are unchanged) or links a new library. Changed scripts: `scripts/check-release-apiabi.sh`, `scripts/snapdragon/run.py`, `examples/sycl/build.sh`, `examples/sycl/win-build-sycl.bat`, `.devops/intel.Dockerfile` and four GitHub workflows (SYCL builds now install `libssl-dev` and drop `-DLLAMA_OPENSSL=OFF`); asha runs none of them.
- **asha's fixed flags at this tree.** Declared by `option()`: `LLAMA_BUILD_TESTS` (`CMakeLists.txt:132`), `LLAMA_BUILD_EXAMPLES` (134), `LLAMA_BUILD_UI` (137, default OFF), `LLAMA_USE_PREBUILT_UI` (138, default ON), `LLAMA_OPENSSL` (144, default ON), `LLAMA_LLGUIDANCE` (146), `BUILD_SHARED_LIBS` (79; and `ggml/CMakeLists.txt:85`), `GGML_BACKEND_DL` (`ggml/CMakeLists.txt:86`), `GGML_NATIVE` (123), `GGML_CCACHE` (125), `GGML_CPU_KLEIDIAI` (153), `GGML_METAL` (239), `GGML_METAL_EMBED_LIBRARY` (242), `GGML_OPENMP` (248), `GGML_OPENMP_FETCH` (249), `GGML_RPC` (250). Not declared by `option()` but read: `LLAMA_BUILD_BORINGSSL` and `LLAMA_BUILD_LIBRESSL`, tested by `if()` in `vendor/cpp-httplib/CMakeLists.txt:42` and `85`, so passing them `OFF` keeps both fetches off. Named nowhere in the tree: `LLAMA_CONNECT` (as the plan's build notes record, it exists at `v1.0.0` alone); it is written to the cache untyped and R23 logs it `engine.option_unused`. The `CMAKE_*` flags and `FETCHCONTENT_FULLY_DISCONNECTED` are CMake's own. None of these declarations is in a file the diff touches, so each is as at `v0.7.0`. `GGML_NATIVE` is forced off only for s390x (`ggml/src/CMakeLists.txt:465`). The FetchContent and ExternalProject uses at the commit (KleidiAI, CCCL, BoringSSL, LibreSSL, LLGuidance, Hexagon, Vulkan, virtgpu, ZenDNN) are all unchanged and all behind a flag asha sets off or a backend it does not enable.

## Binary and generated content

Read: the diff's file headers and `git diff --numstat` (no `-` counts), a search for `GIT binary patch` (none), for added lines over 400 characters, and for generated-file markers.

- **No binary file, embedded blob, minified or generated code is added.** The added lines over 400 characters are prose in `skills/slice-model/SKILL.md`, `tools/server/README.md` and `examples/llama-eval/llama-eval.py`, and Tailwind class lists in `tools/ui/src/lib/components/ui/select/select-{content,trigger}.svelte` and one `ModelsDiscover…DraftDownloadButton.svelte`; no added line carries an "auto-generated" or "do not edit" marker.
- Added data: `models/templates/muse-spark.jinja` (228 lines, a chat template), `tests/fusion/MTL.csv` (eight rows of test baseline). Large hand-written sources: `ggml/src/ggml-hexagon/htp-repack.cpp` (1,195 lines, Hexagon only) and `src/models/deepseek41.cpp` (945 lines).

## Parsing of the model file

Read: `src/models/deepseek41.cpp` whole, `src/models/models.h:1448-1480`, the diffs of `src/llama-model-loader.cpp`, `src/llama-model.cpp`, `src/llama-hparams.h`, `src/llama-arch.{h,cpp}`, `src/llama-kv-cache-dsv4.cpp`, `src/llama-graph.cpp`, `src/llama-vocab.cpp`, `ggml/src/ggml.c`, `ggml/src/ggml-quants.c`, `ggml/src/ggml-common.h`, `ggml/src/ggml-cpu/{ggml-cpu.cpp,ops.cpp}`, and `src/llama-impl.cpp:23-40`, `ggml/src/ggml-cpu/ops.cpp:5311`.

- **DeepSeek V4.1 (`LLM_ARCH_DEEPSEEK41`, the pinned file's architecture), `load_arch_hparams`, `deepseek41.cpp:25-118`.** The KV and index source layer lists are checked against `n_layer` (lines 39-45), each compressed layer must have a matching source of the same ratio, and a ratio above 2 is refused (lines 49-66); the candidate source layer is checked against `n_layer` and to be an index source, with block size and top-k blocks above 0 (lines 68-83). Engram: the layer list is checked against `n_layer` (104-108); the array sizes are checked against `n_e*max_ngram` and `n_e*n_cols` and `pad_token_id` against the token map (99-104); each head's bucket count must be at least 2 and `offset + count` at most `INT32_MAX` (110-115); the table tensor must have at least the rows the heads address (`load_arch_tensors`, lines 142-155). At run time a token id is looked up in the token map only when in range (line 238), and every row gathered from the Engram table or the token embeddings is asserted in range: `ggml/src/ggml-cpu/ops.cpp:5311` (CPU `GET_ROWS`, where the loader forces the table, `src/llama-model-loader.cpp:1272-1278`), `src/llama-impl.cpp:36` (prefetch) and `src/llama-graph.cpp:89` (host gather). **Two bounds are wrong**: `engram_n_cols()` is a 32-bit product that can wrap while the loop that uses it does not (finding M1), and `offset + count` is a 64-bit sum that can wrap (finding L1).
- **New tensor type `GGML_TYPE_MXFP8` = 43** (`ggml/include/ggml.h:433`, `ggml/src/ggml.c:771-778`, `ggml-quants.c`): fixed 33-byte blocks of 32 values, so a tensor's size follows from its shape through the existing type traits; the CPU backend accepts it only as `GET_ROWS` source 0 (`ggml-cpu.cpp:432-441`), and `ggml_validate_row_data` validates its E8M0 scales. The Metal backend has no case for it and leaves it to the CPU.
- **New keys read by other architectures** — Beam, Kolibri-1, Muse Spark, Mellum's MTP, Mistral 3's realtime delay, DFlash's single-pass flag (`src/models/{beam,kolibri1,muse-spark,mellum,mistral3,dflash}.cpp`) — use the loader's existing `get_key`/`get_arr`/`get_key_or_arr`, which bound arrays to their fixed sizes; each runs only for a file that declares that architecture, which the pinned file does not.
- **`src/llama-kv-cache-dsv4.cpp`** gains mirrors of compressed KV per device and a refill on state restore (lines 453-477); the row counts come from a saved session state, not the model file, and asha passes no `--slot-save-path`.
- **`tools/mtmd/clip.cpp`** gains readers for Voxtral realtime and Muse Spark audio projectors; they run only for an `--mmproj` file, which R12's allow-list does not let an entry pass.

## Code asha never runs

Listed and set aside (the engine lists `tools: none`):

- **Conversion and the quantiser:** `convert_hf_to_gguf.py`, `convert_hf_to_gguf_update.py`, `conversion/` (12 files, including the new `deepseek41.py`, `beam.py`, `muse_spark.py`), `gguf-py/` (6 files), `src/llama-quant.cpp`, `src/llama-model-saver.cpp`, `ggml_quantize_chunk`'s MXFP8 case.
- **Tests:** `tests/` (`test-backend-ops.cpp`, `test-chat.cpp`, `test-fusion.cpp`, `test-jinja.cpp`, `test-llama-archs.cpp`, `test-model-resolution.cpp`, `test-mtmd-impl.cpp`, `fusion/`), `tools/server/tests/`, `tools/ui/tests/`, `gguf-py/tests/`.
- **Other programs and languages:** `tools/ui/` (Svelte/TypeScript, not built), `tools/mtmd/mtmd-cli.cpp` and the `mtmd` library's audio paths (no `--mmproj`), `examples/` (`llama-eval/`, `sycl/`), `skills/slice-model/`, `scripts/`, `docs/`, `.github/`, `.devops/`, `.pi/gg/SYSTEM.md`, `AGENTS.md`, `.flake8`, `ty.toml`.
- **Backends not compiled by `-DGGML_METAL=ON` on Apple Silicon:** `ggml/src/ggml-cuda/`, `ggml-sycl/`, `ggml-vulkan/`, `ggml-opencl/`, `ggml-hexagon/`, `ggml-cpu/arch/s390/`, and `ggml-cpu/tiled/tiled-kernel.cpp` (AVX2).
- **Server code that runs only in router mode or with `-hf`:** `tools/server/server-models.{cpp,h}`, the download paths of `common/download.cpp` and the proxy of `common/http.h`.
- **Speculative drafts:** `src/models/dflash.cpp` and the DSpark draft path (`deepseek41.cpp:211-216`); no entry passes `--spec-type` or a draft model.

## Findings

- **M1 — medium. A crafted DeepSeek V4.1 GGUF can make the server write out of bounds on the heap.** `src/models/models.h:1465` computes `engram_n_cols()` as `(engram_max_ngram - 1)*engram_n_head` in `uint32_t`; both factors are read unbounded from the file (`%s.ple.ngram_size`, `%s.ple.heads_per_ngram`, `src/models/deepseek41.cpp:89-90`). The consistency checks at `deepseek41.cpp:99-115` and the tensor shape at line 193 use the wrapped product, but `engram_hash` (`deepseek41.cpp:225-263`) sizes `out` by the wrapped `n_cols` (line 241) and then indexes `primes[col]`, `offs[col]` and `out[i*n_cols + col]` (line 260) with `col = (o - 1)*n_head + h` computed in `int64_t`, up to the unwrapped product. A file with, say, `ngram_size - 1 = 3` and `heads_per_ngram = 2863311531` (so the product wraps to 1) passes every load check with arrays sized for one column, and the first decode (`llm_graph_input_dsv41::set_input`, lines 292-301) reads and writes far past both buffers. Not high: asha loads only a model whose revision and every file's sha256 it pins (R18, rules/models.md), so this is reachable only if the pinned file itself is malicious. Not low: it is memory corruption from fields of the model file, exactly the bound heading 7 asks for, in code new to this diff and on the path of the one architecture this engine exists to serve. A fix is to bound both factors (for example `max_ngram` at most a small constant, and the product checked in 64 bits against `UINT32_MAX`) before line 99.
- **L1 — low. The Engram bucket-range check can be passed by wrap-around.** `src/models/deepseek41.cpp:112` tests `engram_offsets[c] + engram_primes[c] > INT32_MAX` with a `uint64_t` sum, which wraps for an offset near 2^64; the row count derived at lines 143-146 wraps the same way. The row ids that result are then out of range or negative, but every gather asserts its rows (`ggml/src/ggml-cpu/ops.cpp:5311`, `src/llama-impl.cpp:36`, `src/llama-graph.cpp:89`), so a crafted file aborts the server rather than reading out of bounds. Checking `offset > INT32_MAX - count` instead would refuse it at load.
- **L2 — low. A client-supplied message key named `__tool_call_extras` is taken for the internal one.** `common/chat.cpp:431-465` copies every unknown message key into `extra_json`, including a client's own `__tool_call_extras`, and `render_message_to_json_deepseek_v4_1` (lines 572-586) indexes it as an array of objects. A value of another shape makes the request fail with a JSON type error (caught and answered as an error), or adds fields to the rendered tool calls that the client could already send; only the DeepSeek V4.1 template is affected. Reserving the key (refusing it from the client) would remove the collision.

high: 0
medium: 1
low: 2

**The owner's acceptance.** M1 accepted by the owner, 2026-11-28, record `model-builds-engine-b-m1`. The owner chose option (a), "Accept the finding by name", at 10:08 AM Central, to a question that named this medium finding, its cause (the unbounded Engram column count) and this build, and asked whether to accept it. M1 stands as written above and is not fixed: it is reachable only through a crafted model file, and asha serves only the file whose every sha256 it pins (model-builds R18). L1 and L2 are lows and need no acceptance (R4).

**How the acceptance came to name M1.** The record put this review to the owner under step 8e's rule that a medium keeps engine B unbuilt (record `model-builds-8e-engine-b-medium`, answered 3:38 PM Central, 2026-11-27: *"We have the unsloth DeepSeek 4.1 Flash 1017 Q4 server working on studio server - can't you mirror what that uses?"*); the owner answered `model-builds-engine-b-mirror` at 9:03 PM Central: *"Examine the llama.cpp installation used for the unsloth DeepSeek 4.1 server and mirror that."* The read-only look that answer allowed (9:42 PM Central) found the owner's working server built from `ggml-org/llama.cpp` at `b72050d03ae14bb3cb5138ecefab3f3f65157d31`, a clean tree, this engine's commit, serving the nine files whose sha256 asha's entry pins, so the engine was committed. That answer was 'other' and did not name M1, so this record and the engine file cited it as an acceptance that was the lead's reading, which R4 forbids; the plan's completion review found it (its M2, 2026-11-28), and the owner's answer (a) to `model-builds-engine-b-m1`, 10:08 AM Central the same day, is the acceptance by name that replaces it.
