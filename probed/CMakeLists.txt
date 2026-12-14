file(GLOB_RECURSE PROBED_SRC_FILES
    "${CMAKE_CURRENT_SOURCE_DIR}/*.cpp"
)

add_executable(pz-probed ${PROBED_SRC_FILES})

target_include_directories(pz-probed PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}
)

target_link_libraries(pz-probed PRIVATE
    pz-shared
    spdlog::spdlog
    OpenSSL::SSL
    OpenSSL::Crypto
    Boost::boost
    Threads::Threads
)
