add_custom_target(build-tests)

find_program(NODE_EXECUTABLE NAMES node nodejs)
if(NODE_EXECUTABLE)
    add_test(NAME settings-staging
             COMMAND ${NODE_EXECUTABLE} --test
                     ${CMAKE_CURRENT_SOURCE_DIR}/test_settings_staging.cjs)
else()
    message(STATUS "node not found — skipping the settings-staging suite")
endif()

if(NOT GTest_FOUND)
    message(STATUS "GoogleTest not found — skipping tests/ (run ./pretzel install to enable)")
    return()
endif()

include(GoogleTest)

function(pz_add_test name source)
    add_executable(${name} EXCLUDE_FROM_ALL ${source})

    target_link_libraries(${name} PRIVATE
        pz-shared
        GTest::gtest
        ${ARGN}
    )

    add_dependencies(build-tests ${name})
    gtest_discover_tests(${name} DISCOVERY_MODE PRE_TEST)
endfunction()

pz_add_test(test-password-hash      test_password_hash.cpp      GTest::gtest_main)
pz_add_test(test-ipc-protocol       test_ipc_protocol.cpp       GTest::gtest_main)
pz_add_test(test-ipc-codec          test_ipc_codec.cpp          GTest::gtest_main)
pz_add_test(test-static-file-cache  test_static_file_cache.cpp  GTest::gtest_main)
pz_add_test(test-url-encode         test_url_encode.cpp         GTest::gtest_main)
pz_add_test(test-api-refs           test_api_refs.cpp           GTest::gtest_main)
pz_add_test(test-byte-ring-buffer   test_byte_ring_buffer.cpp   GTest::gtest_main)
pz_add_test(test-http-beast        test_http_beast.cpp         GTest::gtest_main)
pz_add_test(test-base64            test_base64.cpp             GTest::gtest_main)
pz_add_test(test-hex               test_hex.cpp                GTest::gtest_main)
pz_add_test(test-ticket-map        test_ticket_map.cpp         GTest::gtest_main)
pz_add_test(test-timestamp         test_timestamp.cpp          GTest::gtest_main)

pz_add_test(test-secret             test_secret.cpp)

pz_add_test(test-collection-sample  test_collection_sample.cpp  GTest::gtest_main)
target_sources(test-collection-sample PRIVATE
    ${CMAKE_SOURCE_DIR}/collectord/service/api/ApiUtil.cpp)
target_include_directories(test-collection-sample PRIVATE ${CMAKE_SOURCE_DIR}/collectord)
target_compile_options(test-collection-sample PRIVATE -ffunction-sections -fdata-sections)
target_link_options(test-collection-sample PRIVATE -Wl,--gc-sections)

pz_add_test(test-ngfw-model         test_ngfw_model.cpp         GTest::gtest_main)
target_sources(test-ngfw-model PRIVATE
    ${CMAKE_SOURCE_DIR}/topologyd/service/topology/NgfwModel.cpp)
target_include_directories(test-ngfw-model PRIVATE ${CMAKE_SOURCE_DIR}/topologyd)

pz_add_test(test-ngfw-estate        test_ngfw_estate.cpp        GTest::gtest_main)
target_sources(test-ngfw-estate PRIVATE
    ${CMAKE_SOURCE_DIR}/topologyd/service/topology/NgfwModel.cpp
    ${CMAKE_SOURCE_DIR}/topologyd/service/topology/NgfwOps.cpp
    ${CMAKE_SOURCE_DIR}/topologyd/service/topology/NgfwEstate.cpp)
target_include_directories(test-ngfw-estate PRIVATE ${CMAKE_SOURCE_DIR}/topologyd)

pz_add_test(test-ngfw-paths         test_ngfw_paths.cpp         GTest::gtest_main)
target_sources(test-ngfw-paths PRIVATE
    ${CMAKE_SOURCE_DIR}/topologyd/service/topology/NgfwModel.cpp
    ${CMAKE_SOURCE_DIR}/topologyd/service/topology/NgfwOps.cpp
    ${CMAKE_SOURCE_DIR}/topologyd/service/topology/NgfwPaths.cpp)
target_include_directories(test-ngfw-paths PRIVATE ${CMAKE_SOURCE_DIR}/topologyd)

pz_add_test(test-icmp-codec         test_icmp_codec.cpp         GTest::gtest_main)
target_sources(test-icmp-codec PRIVATE
    ${CMAKE_SOURCE_DIR}/probed/icmp/IcmpCodec.cpp
    ${CMAKE_SOURCE_DIR}/probed/icmp/IcmpPacket.cpp
    ${CMAKE_SOURCE_DIR}/probed/icmp/IcmpProtocol.cpp)
target_include_directories(test-icmp-codec PRIVATE ${CMAKE_SOURCE_DIR}/probed)

pz_add_test(test-okta-client        test_okta_client.cpp)
target_sources(test-okta-client PRIVATE
    ${CMAKE_SOURCE_DIR}/authd/service/auth/OktaClient.cpp)
target_include_directories(test-okta-client PRIVATE ${CMAKE_SOURCE_DIR}/authd)

pkg_check_modules(XMLSEC QUIET xmlsec1-openssl)
find_package(ZLIB QUIET)
if(XMLSEC_FOUND AND ZLIB_FOUND)
    pz_add_test(test-saml-client    test_saml_client.cpp)
    target_sources(test-saml-client PRIVATE
        ${CMAKE_SOURCE_DIR}/authd/service/auth/SamlClient.cpp)
    target_include_directories(test-saml-client PRIVATE ${CMAKE_SOURCE_DIR}/authd ${XMLSEC_INCLUDE_DIRS})
    target_link_libraries(test-saml-client PRIVATE ${XMLSEC_LIBRARIES} ZLIB::ZLIB)
    target_compile_options(test-saml-client PRIVATE ${XMLSEC_CFLAGS_OTHER})
else()
    message(STATUS "xmlsec1-openssl or zlib not found — skipping test-saml-client")
endif()

pz_add_test(test-ingest-routing     test_ingest_routing.cpp)
target_sources(test-ingest-routing PRIVATE
    ${CMAKE_SOURCE_DIR}/apid/service/ingest/IngestRouting.cpp)
target_include_directories(test-ingest-routing PRIVATE ${CMAKE_SOURCE_DIR}/apid)

pz_add_test(test-api-util           test_api_util.cpp           GTest::gtest_main)
target_sources(test-api-util PRIVATE
    ${CMAKE_SOURCE_DIR}/collectord/service/api/ApiUtil.cpp)
target_include_directories(test-api-util PRIVATE ${CMAKE_SOURCE_DIR}/collectord)
target_compile_options(test-api-util PRIVATE -ffunction-sections -fdata-sections)
target_link_options(test-api-util PRIVATE -Wl,--gc-sections)

pz_add_test(test-inventory-projection  test_inventory_projection.cpp  GTest::gtest_main)
target_sources(test-inventory-projection PRIVATE
    ${CMAKE_SOURCE_DIR}/engined/service/probe/InventoryProjection.cpp)
target_include_directories(test-inventory-projection PRIVATE ${CMAKE_SOURCE_DIR}/engined)

pz_add_test(test-settings-validation  test_settings_validation.cpp  GTest::gtest_main)
target_sources(test-settings-validation PRIVATE
    ${CMAKE_SOURCE_DIR}/mgmtd/service/web/controller/SettingsValidation.cpp)
target_include_directories(test-settings-validation PRIVATE ${CMAKE_SOURCE_DIR}/mgmtd)

pz_add_test(test-web-util           test_web_util.cpp           GTest::gtest_main)
target_include_directories(test-web-util PRIVATE ${CMAKE_SOURCE_DIR}/mgmtd)
